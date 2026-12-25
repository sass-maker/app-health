import { FleetMetrics } from '../src/FleetMetrics.js';
import {
  updateWorkspaceRole,
  workspaceScope,
  selectWorkspace,
} from '../src/lib/workspace-scope.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OperationsView } from '../src/OperationsView.js';
import { operationsFixture } from './operations-fixture.js';

beforeEach(() => {
  selectWorkspace('operations-fixture');
  updateWorkspaceRole('owner', workspaceScope().epoch);
});
afterEach(() => vi.unstubAllGlobals());
const membershipHeaders = { 'x-app-health-fleet-membership': 'a'.repeat(64) };
const previewResponse = (snapshot = operationsFixture()) =>
  Response.json(snapshot, {
    headers: { 'x-app-health-operations-source': 'local-preview' },
  });

it('shows actual scope, keeps inaccessible feeds out of the attention inbox, and filters public/internal', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse()),
  );
  render(<OperationsView ownerToken="owner" />);
  expect(await screen.findByText('Current build failed')).toBeTruthy();
  expect(screen.getByText('Private usage is stale')).toBeTruthy();
  expect(screen.queryByText('Security access is unavailable')).toBeNull();
  expect(screen.getByText('3 feeds checked · 2 with readable data')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'public 1' }));
  expect(screen.getByText('Current build failed')).toBeTruthy();
  expect(screen.queryByText('Private usage is stale')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'internal 1' }));
  expect(screen.queryByText('Current build failed')).toBeNull();
  expect(screen.getByText('Private usage is stale')).toBeTruthy();
  expect(screen.getByText('0 products · 0 experiments · 1 platforms')).toBeTruthy();
});
it('shows producers, collectors and explicit missing connections in the source inventory', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse()),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'sources 2' }), {
    button: 0,
    ctrlKey: false,
  });
  expect(screen.getByLabelText('Source inventory')).toHaveTextContent('Produced by GitHub Actions');
  expect(screen.getByText('Automatic repairs')).toBeTruthy();
  expect(screen.getByText('No repair executor connected.')).toBeTruthy();
  expect(screen.getAllByText('not connected in scope').length).toBeGreaterThan(0);
});
it('separates device-local MCP measurement gaps from passing hosted authentication boundaries', async () => {
  const fixture = operationsFixture();
  fixture.families.push({
    id: 'mcp-health',
    name: 'MCP connections',
    producer: 'Fleet MCP endpoints',
    collector: 'Daily production monitor',
    connected: true,
    limitations: 'Scope-qualified checks.',
  });
  const base = {
    ...fixture.feeds[0],
    familyId: 'mcp-health',
    collector: 'Daily production monitor',
  };
  fixture.feeds.push(
    { ...base, id: 'mcp:account', name: 'Account MCP', health: 'attention' },
    {
      ...base,
      id: 'mcp:local:internal',
      name: 'Local MCP',
      projectIds: ['internal'],
      collectedAt: null,
      observedAt: null,
      health: 'unavailable',
      freshness: 'missing',
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse(fixture)),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  expect(screen.getByText('5 feeds tracked · 3 with readable data')).toBeTruthy();
  expect(screen.getByText('1 device runtime unmeasured · 2 other gaps')).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'sources 3' }), {
    button: 0,
    ctrlKey: false,
  });
  expect(screen.getByText('auth boundary passed')).toBeTruthy();
  expect(screen.getByText('runtime unmeasured')).toBeTruthy();
  expect(screen.getByText('1 device-local')).toBeTruthy();
});
it('searches observations and labels a failed API without inventing sample rows', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(previewResponse())
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  fireEvent.change(screen.getByLabelText('Search observations'), {
    target: { value: 'does-not-exist' },
  });
  expect(screen.getByText('No observations match this view.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'reload snapshot' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('503');
  expect(screen.getByRole('alert')).toHaveTextContent('Showing the retained snapshot');
  expect(screen.getByLabelText('Search observations')).toHaveValue('does-not-exist');
});

it('retains scope and search while a same-owner snapshot reload is pending and completes', async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(previewResponse())
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  fireEvent.click(screen.getByRole('button', { name: 'public 1' }));
  fireEvent.change(screen.getByLabelText('Search observations'), { target: { value: 'build' } });
  fireEvent.click(screen.getByRole('button', { name: 'reload snapshot' }));
  expect(screen.getByRole('button', { name: 'reload snapshot' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'public 1' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByLabelText('Search observations')).toHaveValue('build');
  expect(screen.getByText('Current build failed')).toBeTruthy();
  finish(previewResponse());
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'reload snapshot' })).toBeEnabled(),
  );
  expect(screen.getByRole('button', { name: 'public 1' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByLabelText('Search observations')).toHaveValue('build');
});

it('explains a forbidden workspace instead of advising another collection', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 403 })),
  );
  render(<OperationsView ownerToken="owner" />);
  expect(await screen.findByText('Fleet owner workspace required')).toBeTruthy();
});

it.each([401, 403])(
  'clears retained private data when a reload loses authorization (%s)',
  async (status) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(previewResponse())
        .mockResolvedValueOnce(new Response(null, { status })),
    );
    render(<OperationsView ownerToken="owner" />);
    await screen.findByText('Current build failed');
    fireEvent.click(screen.getByRole('button', { name: 'reload snapshot' }));
    expect(await screen.findByText('Fleet owner workspace required')).toBeTruthy();
    expect(screen.queryByText('Current build failed')).toBeNull();
  },
);

it('keeps an unavailable Site Health connection in attention while security permission gaps stay separate', async () => {
  const snapshot = operationsFixture();
  snapshot.families.push({
    id: 'collectors',
    name: 'Data collector health',
    producer: 'Site Health',
    collector: 'Loopback API',
    connected: false,
    limitations: 'Source connection unavailable.',
  });
  snapshot.feeds.push({
    ...snapshot.feeds[2],
    id: 'site-health-offline',
    familyId: 'collectors',
    name: 'Site Health connection',
    projectIds: [],
  });
  snapshot.observations.push({
    ...snapshot.observations[2],
    id: 'site-health-failed',
    feedId: 'site-health-offline',
    projectId: null,
    title: 'Site Health connection failed',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse(snapshot)),
  );
  render(<OperationsView ownerToken="owner" />);
  expect(await screen.findByText('Site Health connection failed')).toBeTruthy();
  expect(screen.queryByText('Security access is unavailable')).toBeNull();
});

it('orders equal-severity observations newest first and leaves unknown dates last', async () => {
  const snapshot = operationsFixture();
  const base = snapshot.observations[0];
  snapshot.observations = [
    { ...base, id: 'older', title: 'Old GitHub error', observedAt: '2026-01-01T00:00:00Z' },
    { ...base, id: 'unknown', title: 'Undated error', observedAt: null },
    { ...base, id: 'newer', title: 'New probe error', observedAt: '2026-11-07T00:00:00Z' },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse(snapshot)),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('New probe error');
  const rows = screen.getAllByRole('heading', { level: 3 }).map((node) => node.textContent);
  expect(rows).toEqual(['New probe error', 'Old GitHub error', 'Undated error']);
});
it('does not keep previous owner data visible while changing owner context', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(previewResponse())
      .mockImplementation(() => new Promise<Response>(() => {})),
  );
  const view = render(<OperationsView ownerToken="first" />);
  await screen.findByText('Current build failed');
  view.rerender(<OperationsView ownerToken="second" />);
  expect(screen.queryByText('Current build failed')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Reading');
});
it('shows an explicit not-connected state when the production route is absent', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  render(<OperationsView ownerToken="owner" />);
  expect(await screen.findByText('Operations sources are not connected here.')).toBeTruthy();
  expect(screen.queryByText('Current build failed')).toBeNull();
});

it.each([401, 403])(
  'clears previously rendered cloud metric values when authorization is denied (%s)',
  async (status) => {
    const now = Date.now(),
      snapshot = {
        schema_version: 1,
        source: 'fleet-cloud',
        generated_at: now,
        projects: [
          {
            catalog_id: 'private-fixture',
            observations: [
              {
                metric: 'domain_rating',
                value: 42,
                observed_at: now - 100,
                fresh_until: now + 1000,
                state: 'current',
              },
            ],
          },
        ],
      };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ snapshot }, { headers: membershipHeaders }))
        .mockResolvedValueOnce(new Response(null, { status })),
    );
    render(<FleetMetrics ownerToken="owner" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
    await screen.findByText('private-fixture');
    expect(screen.getByRole('link', { name: 'Open full Fleet workspace' })).toHaveAttribute(
      'href',
      'https://app-health-fleet.sassmaker.com/readiness/',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText('private-fixture')).toBeNull());
    expect(screen.queryByRole('link', { name: 'Open full Fleet workspace' })).toBeNull();
  },
);

it.each(['operations', 'fleet'])(
  'denial in either production panel clears both private reports (%s)',
  async (panel) => {
    const now = Date.now(),
      snapshot = {
        schema_version: 1,
        source: 'fleet-cloud',
        generated_at: now,
        projects: [
          {
            catalog_id: 'private-fixture',
            observations: [
              {
                metric: 'domain_rating',
                value: 42,
                observed_at: now - 100,
                fresh_until: now + 1000,
                state: 'current',
              },
            ],
          },
        ],
      };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(operationsFixture(), { headers: membershipHeaders }))
        .mockResolvedValueOnce(Response.json({ snapshot }, { headers: membershipHeaders }))
        .mockResolvedValueOnce(new Response(null, { status: 401 })),
    );
    render(<OperationsView ownerToken="owner" />);
    await screen.findByText('Current build failed');
    fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
    await screen.findByText('private-fixture');
    fireEvent.click(
      screen.getByRole('button', { name: panel === 'operations' ? 'reload snapshot' : 'Refresh' }),
    );
    await screen.findByText('Fleet owner workspace required');
    expect(screen.queryByText('private-fixture')).toBeNull();
    expect(screen.queryByText('Current build failed')).toBeNull();
  },
);

it.each([401, 403])(
  'denied local summary import clears previously authorized private evidence (%s)',
  async (status) => {
    const now = Date.now(),
      snapshot = {
        schema_version: 1,
        source: 'fleet-local',
        generated_at: now,
        projects: [
          {
            catalog_id: 'private-fixture',
            observations: [
              {
                metric: 'domain_rating',
                value: 42,
                observed_at: now - 100,
                fresh_until: now + 1000,
                state: 'current',
              },
            ],
          },
        ],
      };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ snapshot }))
        .mockResolvedValueOnce(new Response(null, { status })),
    );
    render(<FleetMetrics ownerToken="owner" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
    await screen.findByText('private-fixture');
    expect(screen.queryByRole('link', { name: 'Open full Fleet workspace' })).toBeNull();
    fireEvent.change(screen.getByLabelText('App Health Fleet summary'), {
      target: { files: [{ size: 100, text: async () => JSON.stringify(snapshot) }] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Import summary' }));
    await waitFor(() => expect(screen.queryByText('private-fixture')).toBeNull());
    expect(screen.queryByLabelText('App Health Fleet summary')).toBeNull();
  },
);

it('stops automatic Operations reads after a denial even when account bootstrap restores the owner role', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Fleet owner workspace required');
  const epoch = workspaceScope().epoch;
  act(() => updateWorkspaceRole('owner', epoch));
  await screen.findByText('Operations sources are unavailable');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(workspaceScope().epoch).toBe(epoch);
  fireEvent.click(screen.getByRole('button', { name: /try again/i }));
  await screen.findByText('Fleet owner workspace required');
  expect(fetch).toHaveBeenCalledTimes(2);
  act(() => updateWorkspaceRole('owner', workspaceScope().epoch));
  await screen.findByText('Operations sources are unavailable');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['operations', 'fleet'])(
  'retains only membership-qualified failed reads and clears both panels if continuity is lost (%s)',
  async (panel) => {
    const revision = 'a'.repeat(64),
      headers = { 'x-app-health-fleet-membership': revision },
      now = Date.now();
    const snapshot = {
      schema_version: 1,
      source: 'fleet-cloud',
      generated_at: now,
      projects: [
        {
          catalog_id: 'private-fixture',
          observations: [
            {
              metric: 'domain_rating',
              value: 42,
              observed_at: now - 100,
              fresh_until: now + 1000,
              state: 'current',
            },
          ],
        },
      ],
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(operationsFixture(), { headers }))
      .mockResolvedValueOnce(Response.json({ snapshot }, { headers }))
      .mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503, headers }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    render(<OperationsView ownerToken="owner" />);
    await screen.findByText('Current build failed');
    fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
    await screen.findByText('private-fixture');
    const button = panel === 'operations' ? 'reload snapshot' : 'Refresh';
    fireEvent.click(screen.getByRole('button', { name: button }));
    await screen.findByRole('alert');
    expect(screen.getByText('private-fixture')).toBeTruthy();
    expect(screen.getByText('Current build failed')).toBeTruthy();
    expect(new Headers(fetch.mock.calls[2][1].headers).get('x-app-health-fleet-membership')).toBe(
      revision,
    );
    fireEvent.click(screen.getByRole('button', { name: button }));
    await screen.findByText('Fleet owner workspace required');
    expect(screen.queryByText('private-fixture')).toBeNull();
    expect(screen.queryByText('Current build failed')).toBeNull();
  },
);

it.each([false, true])(
  'rejects headerless production Operations before any private data is displayed, including first-qualified failure (%s)',
  async (qualified) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(operationsFixture()))
      .mockResolvedValueOnce(
        new Response(null, { status: 503, headers: qualified ? membershipHeaders : {} }),
      );
    vi.stubGlobal('fetch', fetch);
    render(<OperationsView ownerToken="owner" />);
    await screen.findByText('Fleet owner workspace required');
    expect(screen.queryByText('Current build failed')).toBeNull();
    act(() => updateWorkspaceRole('owner', workspaceScope().epoch));
    fireEvent.click(await screen.findByRole('button', { name: 'try again' }));
    await screen.findByText('Operations sources are unavailable');
    expect(screen.queryByText('Current build failed')).toBeNull();
    expect(workspaceScope().fleetMembershipRevision).toBe('');
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);
it.each([false, true])(
  'rejects unqualified cloud Fleet metrics without adopting revision from failure (%s)',
  async (qualified) => {
    const now = Date.now(),
      snapshot = {
        schema_version: 1,
        source: 'fleet-cloud',
        generated_at: now,
        projects: [
          {
            catalog_id: 'private-fixture',
            observations: [
              {
                metric: 'domain_rating',
                value: 42,
                observed_at: now - 100,
                fresh_until: now + 1000,
                state: 'current',
              },
            ],
          },
        ],
      };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ snapshot }))
      .mockResolvedValueOnce(
        Response.json(
          { source: 'fleet-cloud', error: 'Unavailable' },
          { status: 503, headers: qualified ? membershipHeaders : {} },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    render(<FleetMetrics ownerToken="owner" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Fleet metrics' }));
    await waitFor(() => expect(workspaceScope().role).toBe('unknown'));
    expect(screen.queryByText('private-fixture')).toBeNull();
    act(() => updateWorkspaceRole('owner', workspaceScope().epoch));
    fireEvent.click(await screen.findByRole('button', { name: 'Open Fleet metrics' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unavailable');
    expect(screen.queryByText('private-fixture')).toBeNull();
    expect(workspaceScope().fleetMembershipRevision).toBe('');
  },
);

it('counts only current owner-device readings and renders their separate status and expiration', async () => {
  const fixture = operationsFixture();
  fixture.families.push({
    id: 'mcp-health',
    name: 'MCP connections',
    producer: 'Fleet MCP',
    collector: 'Daily monitor',
    connected: true,
    limitations: 'Separate checks',
  });
  const base = {
    ...fixture.feeds[0],
    familyId: 'mcp-health',
    collectedAt: null,
    observedAt: null,
    health: 'unavailable' as const,
    freshness: 'missing' as const,
    maximumAgeMs: 36 * 3_600_000,
  };
  fixture.feeds.push(
    {
      ...base,
      name: 'Current local MCP',
      id: 'mcp:local:internal',
      projectIds: ['internal'],
      localRuntime: { status: 'passed', checkedAt: new Date().toISOString() },
    },
    {
      ...base,
      name: 'Old local MCP',
      id: 'mcp:local:public',
      projectIds: ['public'],
      localRuntime: {
        status: 'failed',
        checkedAt: new Date(Date.now() - 37 * 3_600_000).toISOString(),
      },
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse(fixture)),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  expect(
    screen.getByText('1 device runtime unmeasured · 2 other gaps · 1 device runtime measured'),
  ).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'sources 3' }), {
    button: 0,
    ctrlKey: false,
  });
  expect(screen.getByText('runtime passed')).toBeTruthy();
  expect(screen.getByText('runtime stale')).toBeTruthy();
  expect(screen.getAllByText('Owner device check')).toHaveLength(2);
});

it('negotiates device runtime and describes current versus expired device observations independently of cloud freshness', async () => {
  const snapshot = operationsFixture();
  snapshot.families.push({
    id: 'mcp-health',
    name: 'MCP connections',
    producer: 'Fleet MCP',
    collector: 'Daily monitor',
    connected: true,
    limitations: 'Separate checks',
  });
  for (const [projectId, checkedAt] of [
    ['internal', new Date().toISOString()],
    ['public', new Date(Date.now() - 37 * 3_600_000).toISOString()],
  ]) {
    const id = `mcp:local:${projectId}`;
    snapshot.feeds.push({
      ...snapshot.feeds[0],
      familyId: 'mcp-health',
      id,
      name: `${projectId} local adapter`,
      projectIds: [projectId],
      collectedAt: null,
      observedAt: null,
      health: 'unavailable',
      freshness: 'missing',
      maximumAgeMs: 36 * 3_600_000,
      localRuntime: { status: 'failed', checkedAt },
    });
    snapshot.observations.push({
      ...snapshot.observations[0],
      id: `${id}:device-runtime`,
      feedId: id,
      projectId,
      scope: 'device-mcp',
      title: `${projectId} owner device check failed`,
      severity: 'warning',
      status: 'open',
      observedAt: checkedAt,
    });
  }
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => previewResponse(snapshot));
  vi.stubGlobal('fetch', fetch);
  render(<OperationsView ownerToken="owner" />);
  const failed = await screen.findByText('internal owner device check failed');
  expect(within(failed.closest('li')!).queryByText(/Retained finding|check expired/)).toBeNull();
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('x-app-health-operations-aging')).toBe(
    'v1',
  );
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('x-app-health-device-mcp-health')).toBe(
    'v1',
  );
  expect(
    new Headers(fetch.mock.calls[0][1]?.headers).get('x-app-health-operations-usage-policy'),
  ).toBe('v1');
  expect(
    new Headers(fetch.mock.calls[0][1]?.headers).get('x-app-health-operations-browser-policy'),
  ).toBe('v1');
  expect(screen.queryByText('public owner device check failed')).toBeNull();
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Observation status' }), {
    key: 'ArrowDown',
  });
  fireEvent.click(await screen.findByRole('option', { name: 'all observations' }));
  const expired = await screen.findByText('public owner device check failed');
  expect(
    within(expired.closest('li')!).getByText(
      'Owner device check expired. Current runtime needs rechecking.',
    ),
  ).toBeTruthy();
});

it('keeps catalog-exempt browser usage informational and out of coverage gaps', async () => {
  const fixture = operationsFixture();
  fixture.feeds[1] = {
    ...fixture.feeds[1],
    id: 'usage:internal',
    producer: 'app-health.browser-report',
    observedAt: null,
    freshness: 'missing',
    usageNotApplicable: true,
    summary: 'Browser usage is out of scope.',
  };
  fixture.observations[1] = {
    ...fixture.observations[1],
    feedId: 'usage:internal',
    severity: 'info',
    status: 'unknown',
    title: 'Browser usage not applicable',
    detail: 'Browser usage is out of scope.',
    observedAt: null,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse(fixture)),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  expect(screen.getByText('3 feeds checked · 1 with readable data')).toBeTruthy();
  expect(screen.getByText('1 informational observations kept separate')).toBeTruthy();
  expect(
    within(screen.getByLabelText('Operations totals')).getByText('Collection coverage gaps')
      .parentElement,
  ).toHaveTextContent('1');
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'sources 1' }), {
    button: 0,
    ctrlKey: false,
  });
  expect(screen.getByText('1 not applicable')).toBeTruthy();
  expect(screen.getByText('catalog policy')).toBeTruthy();
});

it('keeps catalog-exempt ingest out of the coverage count while showing the policy', async () => {
  const fixture = operationsFixture();
  fixture.families.push({
    id: 'runtime-telemetry',
    name: 'Runtime telemetry',
    producer: 'App Health SDKs',
    collector: 'Production workspace health API',
    connected: false,
    limitations: 'Receipt coverage',
  });
  fixture.feeds.push({
    ...fixture.feeds[0],
    id: 'runtime:app:prod',
    familyId: 'runtime-telemetry',
    producer: 'App Health SDKs',
    observedAt: null,
    freshness: 'missing',
    health: 'unknown',
    telemetryNotApplicable: true,
    summary: 'Server request telemetry not applicable by catalog policy',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => previewResponse(fixture)),
  );
  render(<OperationsView ownerToken="owner" />);
  await screen.findByText('Current build failed');
  expect(screen.getByText('4 feeds checked · 2 with readable data')).toBeTruthy();
  expect(
    within(screen.getByLabelText('Operations totals')).getByText('Collection coverage gaps')
      .parentElement,
  ).toHaveTextContent('2');
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'sources 2' }), {
    button: 0,
    ctrlKey: false,
  });
  expect(screen.getByText('1 not applicable')).toBeTruthy();
  expect(screen.getByText('catalog policy')).toBeTruthy();
});
