import { expect, it } from 'vitest';
import {
  currentOperationsSnapshot,
  localMcpSummary,
  localMcpLimitations,
  runtimeObservationCurrent,
  readOperationsSnapshot,
  type OperationsSnapshot,
} from '../src/operations.js';
const observed = '2026-12-17T12:00:00Z';
function fixture(): OperationsSnapshot {
  return {
    schemaVersion: 'operations.v1',
    generatedAt: observed,
    projects: [
      { id: 'one', name: 'One', audience: 'public', kind: 'product' },
      { id: 'two', name: 'Two', audience: 'internal', kind: 'tool' },
    ],
    families: [
      {
        id: 'github-ci',
        name: 'Checks',
        producer: 'GitHub',
        collector: 'Actions',
        connected: true,
        limitations: 'Evidence only',
      },
      {
        id: 'usage',
        name: 'Usage',
        producer: 'App Health',
        collector: 'Reports',
        connected: false,
        limitations: 'Unknown',
      },
    ],
    feeds: [
      {
        id: 'check',
        familyId: 'github-ci',
        name: 'Check',
        projectIds: ['one'],
        producer: 'GitHub',
        collector: 'Actions',
        collectedAt: observed,
        observedAt: observed,
        freshness: 'current',
        health: 'failing',
        summary: 'Failed build',
        limitations: 'Exact revision',
        evidenceUrl: 'https://github.com/fixture/actions/runs/1',
        maximumAgeMs: 3_600_000,
      },
      {
        id: 'usage-two',
        familyId: 'usage',
        name: 'Usage',
        projectIds: ['two'],
        producer: 'App Health',
        collector: 'Reports',
        collectedAt: null,
        observedAt: null,
        freshness: 'missing',
        health: 'unknown',
        summary: 'No measurement',
        limitations: 'Unknown',
      },
    ],
    observations: [
      {
        id: 'finding',
        feedId: 'check',
        projectId: 'one',
        scope: 'production',
        severity: 'warning',
        status: 'open',
        title: 'Failed',
        detail: 'Check failed',
        observedAt: observed,
        evidenceUrl: 'https://github.com/fixture/actions/runs/1',
      },
      {
        id: 'missing',
        feedId: 'usage-two',
        projectId: null,
        scope: 'collector',
        severity: 'info',
        status: 'unknown',
        title: 'Missing',
        detail: 'No receipt',
        observedAt: null,
      },
    ],
  };
}
it('qualifies only the bounded attributed operations projection and retains approved safe links', () => {
  const value = fixture();
  expect(
    readOperationsSnapshot({
      ...value,
      private: 'omit',
      feeds: [{ ...value.feeds[0], private: 'omit' }, value.feeds[1]],
    }),
  ).toEqual(value);
  for (const url of [
    'not-a-url',
    'javascript:alert(1)',
    'https://user:password@fixture.example/',
    'https://fixture.example/?token=x',
    'https://fixture.example/?authorization=x',
  ]) {
    const doc = fixture();
    doc.feeds[0].evidenceUrl = url;
    expect(() => readOperationsSnapshot(doc)).toThrow();
  }
  const doc = fixture();
  doc.feeds[0].evidenceUrl = 'https://fixture.example/home/feed';
  expect(readOperationsSnapshot(doc).feeds[0].evidenceUrl).toBe(doc.feeds[0].evidenceUrl);
});
it('accepts catalog-exempt ingest feeds only without received evidence', () => {
  const value = fixture();
  value.families[1].id = 'runtime-telemetry';
  value.feeds[1] = {
    ...value.feeds[1],
    id: 'runtime:app:prod',
    familyId: 'runtime-telemetry',
    producer: 'App Health SDKs',
    telemetryNotApplicable: true,
  };
  value.observations[1].feedId = value.feeds[1].id;
  expect(readOperationsSnapshot(value).feeds[1].telemetryNotApplicable).toBe(true);
  expect(() =>
    readOperationsSnapshot({
      ...value,
      feeds: [value.feeds[0], { ...value.feeds[1], observedAt: observed, freshness: 'current' }],
    }),
  ).toThrow();
  expect(() =>
    readOperationsSnapshot({
      ...value,
      feeds: [value.feeds[0], { ...value.feeds[1], producer: 'Different producer' }],
    }),
  ).toThrow();
});
it('rejects invalid envelope, date, source, private text and relationships', () => {
  const bad: ((value: OperationsSnapshot) => void)[] = [
    (value) => {
      value.generatedAt = 'invalid';
    },
    (value) => {
      value.projects[0].kind = 'INVALID';
    },
    (value) => {
      value.projects[0].audience = 'private' as never;
    },
    (value) => {
      value.families[0].connected = 'yes' as never;
    },
    (value) => {
      value.feeds[0].summary = '/Users/private/source';
    },
    (value) => {
      value.feeds[0].maximumAgeMs = 1;
    },
    (value) => {
      value.feeds[0].freshness = 'future' as never;
    },
    (value) => {
      value.feeds[0].observedAt = 'invalid';
    },
    (value) => {
      value.observations[0].severity = 'invalid' as never;
    },
    (value) => {
      value.projects.push(value.projects[0]);
    },
    (value) => {
      value.families.push(value.families[0]);
    },
    (value) => {
      value.feeds.push(value.feeds[0]);
    },
    (value) => {
      value.observations.push(value.observations[0]);
    },
    (value) => {
      value.feeds[0].familyId = 'unknown';
    },
    (value) => {
      value.feeds[0].projectIds = ['unknown'];
    },
    (value) => {
      value.observations[0].projectId = 'unknown';
    },
    (value) => {
      value.observations[0].feedId = 'unknown';
    },
  ];
  for (const mutate of bad) {
    const value = fixture();
    mutate(value);
    expect(() => readOperationsSnapshot(value)).toThrow();
  }
  for (const value of [
    null,
    [],
    { ...fixture(), schemaVersion: 'wrong' },
    { ...fixture(), feeds: null },
  ])
    expect(() => readOperationsSnapshot(value)).toThrow();
});
it('does not requalify old or missing observations when current projection time changes', () => {
  const value = fixture(),
    clock = Date.parse(observed) + 1000;
  expect(currentOperationsSnapshot(value, clock).feeds.map((row) => row.freshness)).toEqual([
    'current',
    'missing',
  ]);
  expect(currentOperationsSnapshot(value, clock + 3_600_000).feeds[0].freshness).toBe('stale');
  value.feeds[0].collectedAt = new Date(clock + 600_000).toISOString();
  expect(currentOperationsSnapshot(value, clock).feeds[0].freshness).toBe('stale');
  value.feeds[1].observedAt = observed;
  value.feeds[1].freshness = 'current';
  expect(currentOperationsSnapshot(value, clock).feeds[1].freshness).toBe('current');
  expect(currentOperationsSnapshot(value, clock + 86_400_000).feeds[1].freshness).toBe('stale');
  value.feeds[1].observedAt = null;
  expect(currentOperationsSnapshot(value, clock).feeds[1].freshness).toBe('missing');
});
it('ages hosted MCP checks into an actionable stale warning and preserves existing failures', () => {
  const value = fixture();
  const original = value.feeds[0];
  value.feeds = [
    {
      ...original,
      id: 'mcp:one',
      name: 'One MCP',
      familyId: 'mcp-health',
      health: 'healthy',
      maximumAgeMs: 36 * 3_600_000,
    },
    {
      ...original,
      id: 'mcp:two',
      name: 'Two MCP',
      familyId: 'mcp-health',
      maximumAgeMs: 36 * 3_600_000,
    },
  ];
  value.observations = [{ ...value.observations[0], feedId: 'mcp:two' }];
  const current = currentOperationsSnapshot(value, Date.parse(observed) + 36 * 3_600_000);
  expect(current.feeds[0].health).toBe('healthy');
  const aged = currentOperationsSnapshot(current, Date.parse(observed) + 36 * 3_600_000 + 1);
  expect(aged.feeds.map(({ health }) => health)).toEqual(['unknown', 'failing']);
  expect(aged.observations.map(({ feedId }) => feedId)).toEqual(['mcp:two', 'mcp:one']);
  expect(
    currentOperationsSnapshot(aged, Date.parse(observed) + 37 * 3_600_000).observations,
  ).toEqual(aged.observations);
});

it('reports fixture qualification separately from device-local runtime and expires it with the clock', () => {
  const checkedAt = new Date(observed).toISOString();
  const clock = Date.parse(checkedAt);
  const maximumAgeMs = 36 * 3_600_000;
  expect(localMcpSummary(undefined, clock, maximumAgeMs)).toContain(
    'CI fixture qualification has not been collected.',
  );
  const statuses = [
    ['passed', 'passed at observed main revision'],
    ['failed', 'failed at observed main revision'],
    ['stale', 'stale or from a different revision'],
    ['unverified', 'unverified'],
  ] as const;
  for (const [status, message] of statuses) {
    const qualification = { checkedAt, status };
    expect(localMcpSummary(qualification, clock, maximumAgeMs)).toBe(
      `Device-local adapter · runtime unmeasured. CI fixture qualification: ${message}. Checked ${checkedAt}.`,
    );
    expect(localMcpSummary(qualification, clock + maximumAgeMs + 1, maximumAgeMs)).toContain(
      'stale or from a different revision',
    );
    expect(localMcpSummary(qualification, clock - 60_001, maximumAgeMs)).toContain(
      'stale or from a different revision',
    );
  }
  const value = fixture();
  value.families.push({
    id: 'mcp-health',
    name: 'MCP health',
    producer: 'Fleet MCP monitor',
    collector: 'Actions',
    connected: true,
    limitations: 'Fixture evidence',
  });
  const local = {
    ...value.feeds[0],
    id: 'mcp:local:one',
    familyId: 'mcp-health',
    collectedAt: null,
    observedAt: null,
    freshness: 'missing' as const,
    health: 'unavailable' as const,
    summary: localMcpSummary({ checkedAt, status: 'passed' }, clock, maximumAgeMs),
    maximumAgeMs,
    localQualification: { checkedAt, status: 'passed' as const },
  };
  value.feeds.push(local);
  const parsed = readOperationsSnapshot(value);
  expect(parsed.feeds.at(-1)?.localQualification).toEqual(local.localQualification);
  expect(currentOperationsSnapshot(parsed, clock).feeds.at(-1)).toEqual(local);
  const aged = currentOperationsSnapshot(parsed, clock + maximumAgeMs + 1);
  expect(aged.feeds.at(-1)).toMatchObject({
    freshness: 'missing',
    health: 'unavailable',
    observedAt: null,
    summary: expect.stringContaining('CI fixture qualification: stale'),
  });
  expect(aged.observations.some((row) => row.feedId === local.id)).toBe(false);

  for (const invalid of [
    { ...local, localQualification: null },
    { ...local, localQualification: [] },
    { ...local, localQualification: { status: 'passed' } },
    { ...local, localQualification: { status: 'passed', checkedAt, extra: true } },
    { ...local, localQualification: { status: 'passed', checkedAt: 123 } },
    { ...local, localQualification: { status: 'passed', checkedAt: 'invalid' } },
    { ...local, localQualification: { status: 'passed', checkedAt: observed } },
    { ...local, localQualification: { status: ['passed'], checkedAt } },
    { ...local, localQualification: { status: 'wrong', checkedAt } },
    { ...local, id: 'mcp:hosted:one' },
    { ...local, familyId: 'github-ci' },
    { ...local, observedAt: checkedAt },
    { ...local, freshness: 'current' },
    { ...local, health: 'healthy' },
  ]) {
    expect(() =>
      readOperationsSnapshot({ ...value, feeds: [...value.feeds.slice(0, -1), invalid] }),
    ).toThrow();
  }
});

it('re-ages the separately qualified owner runtime without rewriting CI or hosted health', () => {
  const value = fixture(),
    checkedAt = new Date(observed).toISOString(),
    now = Date.parse(checkedAt),
    maximumAgeMs = 36 * 3_600_000;
  value.families.push({
    id: 'mcp-health',
    name: 'MCP',
    producer: 'Fleet',
    collector: 'Monitor',
    connected: true,
    limitations: 'CI and runtime scope',
  });
  const local = {
    ...value.feeds[0],
    familyId: 'mcp-health',
    id: 'mcp:local:one',
    collectedAt: null,
    observedAt: null,
    freshness: 'missing' as const,
    health: 'unavailable' as const,
    maximumAgeMs,
    localQualification: { checkedAt, status: 'passed' as const },
    localRuntime: { checkedAt, status: 'failed' as const },
  };
  value.feeds.push(local);
  value.observations.push({
    ...value.observations[0],
    id: 'runtime-failure',
    feedId: local.id,
    scope: 'device-mcp',
    observedAt: checkedAt,
  });
  const parsed = readOperationsSnapshot(value);
  expect(parsed.feeds.at(-1)?.localRuntime).toEqual(local.localRuntime);
  const current = currentOperationsSnapshot(parsed, now + maximumAgeMs);
  expect(current.feeds.at(-1)).toMatchObject({
    localRuntime: { status: 'failed' },
    localQualification: local.localQualification,
    health: 'unavailable',
    freshness: 'missing',
    observedAt: null,
    summary: expect.stringContaining('owner device check failed'),
    limitations: expect.stringContaining('owner device MCP check failed'),
  });
  expect(current.observations.find((row) => row.id === 'runtime-failure')?.severity).toBe(
    'warning',
  );
  const aged = currentOperationsSnapshot(parsed, now + maximumAgeMs + 1);
  expect(aged.feeds.at(-1)).toMatchObject({
    localRuntime: { status: 'stale' },
    limitations: expect.stringContaining('Current runtime is unmeasured'),
    localQualification: local.localQualification,
    health: 'unavailable',
    freshness: 'missing',
    observedAt: null,
  });
  expect(aged.observations.find((row) => row.id === 'runtime-failure')).toMatchObject({
    severity: 'info',
    status: 'unknown',
  });
  expect(runtimeObservationCurrent(local.localRuntime, now - 60_001, maximumAgeMs).status).toBe(
    'stale',
  );
  expect(localMcpSummary(undefined, now, maximumAgeMs, { checkedAt, status: 'passed' })).toContain(
    'owner device check passed',
  );
  for (const bad of [
    { ...local, localRuntime: null },
    { ...local, localRuntime: { ...local.localRuntime, extra: true } },
    { ...local, id: 'mcp:hosted:one' },
    { ...local, familyId: 'github-ci' },
    { ...local, observedAt: checkedAt },
    { ...local, health: 'healthy' },
    { ...local, freshness: 'current' },
  ]) {
    expect(() =>
      readOperationsSnapshot({ ...value, feeds: [...value.feeds.slice(0, -1), bad] }),
    ).toThrow();
  }
});

it('describes bounded device check outcomes without claiming wider runtime coverage', () => {
  const checkedAt = new Date(observed).toISOString();
  expect(localMcpLimitations('mcp:local:one')).toContain(
    'Actual device-local runtime is unmeasured.',
  );
  expect(localMcpLimitations('mcp:local:codevetter', { checkedAt, status: 'passed' })).toContain(
    'check passed. The check exercises the installed CodeVetter protocol with an empty test ledger.',
  );
  expect(localMcpLimitations('mcp:local:fleet-social', { checkedAt, status: 'failed' })).toContain(
    'check failed. The check exercises the installed Mashup protocol with empty test state.',
  );
  expect(localMcpLimitations('mcp:local:daddyrad', { checkedAt, status: 'unverified' })).toContain(
    'could not verify runtime. The check exercises the read-only DaddyRad adapter.',
  );
});

it('expires explicitly qualified empty usage in an already loaded snapshot without counting use', () => {
  const value = fixture();
  const checkedAt = new Date(observed).toISOString();
  const now = Date.parse(checkedAt);
  const day = 86_400_000;
  value.projects.push({
    id: 'fleet-social',
    name: 'Fleet Social',
    audience: 'internal',
    kind: 'product',
  });
  const feed = {
    ...value.feeds[1],
    id: 'usage:fleet-social',
    familyId: 'usage',
    projectIds: ['fleet-social'],
    name: 'Fleet Social · automatic usage',
    producer: 'fleet-social.aggregate-ledger',
    observedAt: checkedAt,
    health: 'unknown' as const,
    freshness: 'missing' as const,
    qualifiedEmptyUsage: true as const,
    summary: 'Current workflow ledger contains no retained evidence; usage remains unknown.',
  };
  value.feeds.push(feed);
  const finding = {
    ...value.observations[0],
    id: 'usage:fleet-social:finding',
    feedId: feed.id,
    projectId: 'fleet-social',
    scope: 'collector',
    severity: 'info' as const,
    status: 'unknown' as const,
    title: 'Fleet Social: no retained usage evidence in the current ledger window',
    detail: feed.summary,
    observedAt: checkedAt,
  };
  value.observations.push(finding);
  const parsed = readOperationsSnapshot(value);
  const current = currentOperationsSnapshot(parsed, now + day);
  expect(current.feeds.at(-1)).toEqual(feed);
  expect(current.observations.at(-1)).toEqual(finding);
  const expired = currentOperationsSnapshot(parsed, now + day + 1);
  expect(expired.feeds.at(-1)).toMatchObject({
    health: 'unknown',
    freshness: 'missing',
    summary: 'Usage reading unavailable; this is not zero use.',
  });
  expect(expired.feeds.at(-1)).not.toHaveProperty('qualifiedEmptyUsage');
  expect(expired.feeds.at(-1)?.limitations).toContain('has expired');
  expect(expired.observations.at(-1)).toMatchObject({
    severity: 'warning',
    status: 'open',
    title: 'Fleet Social: missing usage evidence',
    detail: 'Usage reading unavailable; this is not zero use.',
  });
  expect(currentOperationsSnapshot(parsed, now - 300_001).observations.at(-1)?.severity).toBe(
    'warning',
  );
  expect(currentOperationsSnapshot(expired, now + 2 * day)).toEqual(expired);
  for (const invalid of [
    { ...feed, qualifiedEmptyUsage: false },
    { ...feed, familyId: 'github-ci' },
    { ...feed, id: 'usage:one' },
    { ...feed, producer: 'other' },
    { ...feed, projectIds: ['one'] },
    { ...feed, projectIds: ['fleet-social', 'one'] },
    { ...feed, observedAt: null },
    { ...feed, observedAt: 'invalid' },
    { ...feed, freshness: 'current' },
    { ...feed, health: 'healthy' },
  ])
    expect(() =>
      readOperationsSnapshot({ ...value, feeds: [...value.feeds.slice(0, -1), invalid] }),
    ).toThrow();
  const noFinding = { ...parsed, observations: parsed.observations.slice(0, -1) };
  expect(currentOperationsSnapshot(noFinding, now + day + 1).feeds.at(-1)).not.toHaveProperty(
    'qualifiedEmptyUsage',
  );
});
