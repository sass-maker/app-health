import { updateWorkspaceRole, workspaceScope } from '../src/lib/workspace-scope.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { PortfolioBriefingV1 } from '@app-health/contracts';
import { DailyEngagement } from '../src/DailyEngagement.js';

beforeEach(() => updateWorkspaceRole('owner', workspaceScope().epoch));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function flushPromises(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function responseFor(input: RequestInfo | URL): Response {
  return Response.json(String(input).includes('/portfolio-briefing') ? briefing : report);
}

function requestsFor(fetch: ReturnType<typeof vi.fn>, route: string): string[] {
  return fetch.mock.calls.map((call) => String(call[0])).filter((url) => url.includes(route));
}

it('keeps the latest completed India day current on midnight and focus, and preserves a manual date', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-28T18:29:59.000Z'));
  const fetch = vi.fn(async (input: RequestInfo | URL) => responseFor(input));
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  await flushPromises();
  expect(requestsFor(fetch, '/daily-engagement')[0]).toContain('date=2026-09-27');

  await act(async () => vi.advanceTimersByTimeAsync(1_100));
  await flushPromises();
  expect(requestsFor(fetch, '/daily-engagement')).toHaveLength(2);
  expect(requestsFor(fetch, '/daily-engagement')[1]).toContain('date=2026-09-28');

  fireEvent.change(screen.getByLabelText('report date'), { target: { value: '2026-09-25' } });
  await flushPromises();
  vi.setSystemTime(new Date('2026-09-29T18:31:00.000Z'));
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(requestsFor(fetch, '/daily-engagement')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Show latest completed day' }));
  await flushPromises();
  expect(requestsFor(fetch, '/daily-engagement')).toHaveLength(4);
  expect(requestsFor(fetch, '/daily-engagement')[3]).toContain('date=2026-09-29');
});

it('distinguishes CTA repeats, distinct browsers, unavailable counts and measured zeroes on both ledgers', async () => {
  const daily = structuredClone(report);
  Object.assign(daily.products[0], {
    catalog_id: 'looptv',
    action_browsers: { total: 2, returning: 1 },
    primary_action: { name: 'looptv.playback.sustained_30s', count: 2 },
  });
  Object.assign(daily.products[1], { catalog_id: 'live' });
  daily.products[0].cta_events = [
    { name: 'download_opened', count: 17, unique_browsers: 3, estimated: false },
    { name: 'signup_clicked', count: 8, unique_browsers: null, estimated: true },
    { name: 'zero_action', count: 0, unique_browsers: 0, estimated: false },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
    ),
  );
  render(<DailyEngagement ownerToken="owner" />);
  const table = await screen.findByRole('table');
  const mobile = screen.getByRole('list', { name: 'Portfolio project ledger' });
  for (const ledger of [table, mobile]) {
    expect(within(ledger).getByText('Product database · Bucket list items saved')).toBeTruthy();
    expect(
      within(ledger).getByText(
        '2 · Sustained playback for 30 seconds · 1 of 2 browsers acted on a return visit',
      ),
    ).toBeTruthy();
    expect(within(ledger).getByText('17 events · 3 browsers')).toBeTruthy();
    expect(within(ledger).getByText('approx. 8 events · browser count unavailable')).toBeTruthy();
    expect(within(ledger).getByText('0 events · 0 browsers')).toBeTruthy();
    expect(within(ledger).getByText('browser counts are per action and can overlap.')).toBeTruthy();
    expect(
      within(ledger).getByText('actions and browsers').closest('details')?.hasAttribute('open'),
    ).toBe(false);
  }
});

it.each([
  [0, 'unknown'],
  [12, '12'],
] as const)('marks a partial browser sum with %i known visitors', async (count, label) => {
  const daily = structuredClone(report);
  daily.products[0].browser_visitors = count;
  Object.assign(daily.products[1], {
    browser_visitors_applicability: 'applicable',
    browser_visitors_unknown_reason: 'sampled_visitor_group',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
    ),
  );
  render(<DailyEngagement ownerToken="owner" />);
  const stat = (await screen.findByText('known browser counts')).parentElement!;
  expect(within(stat).getByText(label)).toBeTruthy();
  expect(stat.textContent).toContain('1 unknown');
});

it('shows browser counts, action intent, response receipts, sources, and applicable unknown states', async () => {
  expect(PortfolioBriefingV1.safeParse(briefing).success).toBe(true);
  const fetch = vi.fn(async (input: RequestInfo | URL) => responseFor(input));
  const onOpenProduct = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(
    <DailyEngagement
      ownerToken="owner"
      onOpenProduct={onOpenProduct}
      attentionItems={[
        {
          app_id: 'app-atlas',
          name: 'Atlas',
          label: 'Slow requests',
          p95_ms: 2_100,
          error_rate: 0.4,
        },
      ]}
      healthCoverage={{ measured: 1, applicable: 2, total: 2 }}
    />,
  );

  const table = await screen.findByRole('table');
  expect(screen.getByRole('button', { name: 'export 30-day usage' })).toBeTruthy();
  expect(screen.getByText('2 in scope')).toBeTruthy();
  expect(screen.getByText('browser pageviews')).toBeTruthy();
  expect(
    await screen.findByRole('button', { name: 'Filter projects by Google source for 2026-09-27' }),
  ).toBeTruthy();
  expect(screen.getAllByText('100').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText('download intent')).toBeTruthy();
  const primaryActions = within(
    screen.getByRole('region', { name: 'Selected day summary' }),
  ).getByText('primary action events').parentElement!;
  expect(primaryActions.textContent).toContain('≈ 21 tracked CTA events');
  expect(primaryActions.textContent).toContain('unknown');
  expect(requestsFor(fetch, '/daily-engagement')[0]).toContain('primary_action=1');
  expect(screen.getByText('confirmed responses')).toBeTruthy();
  expect(screen.getByText('measured health issues')).toBeTruthy();
  expect(screen.getByText('Atlas: Slow requests')).toBeTruthy();

  const atlas = within(table).getByText('atlas').closest('tr')!;
  expect(within(atlas).getByText('12')).toBeTruthy();
  expect(within(atlas).getByText('approx. 21 events')).toBeTruthy();
  expect(within(atlas).getAllByText('2').length).toBeGreaterThan(0);
  expect(
    within(table).getByRole('button', { name: 'Open Google source for 2026-09-27' }),
  ).toBeTruthy();

  const beacon = within(table).getByText('beacon').closest('tr')!;
  expect(within(beacon).getAllByText('not applicable').length).toBeGreaterThan(0);
  expect(within(beacon).getAllByText('unknown').length).toBeGreaterThan(0);

  fireEvent.click(screen.getByRole('button', { name: /with browser data/ }));
  expect(within(table).getByText('atlas')).toBeTruthy();
  expect(within(table).queryByText('beacon')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /all 2/ }));
  expect(within(table).getByText('beacon')).toBeTruthy();

  fireEvent.click(within(table).getByRole('button', { name: 'Open Google source for 2026-09-27' }));
  expect(onOpenProduct).toHaveBeenCalledWith('app-atlas', 'analytics', 'google.com', '2026-09-27');
  expect(requestsFor(fetch, '/daily-engagement')[0]).toContain('browser_visitor_unknown_reason=1');
});

it('links a canonical ID only to an explicitly selected existing project', async () => {
  const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
    String(input).includes('/v1/catalog/import')
      ? Response.json({
          schema_version: 1,
          projects: [
            {
              catalog_id: 'techdata',
              app_id: 'app-techdata',
              verification_state: 'declared',
            },
          ],
        })
      : responseFor(input),
  );
  vi.stubGlobal('fetch', fetch);
  render(
    <DailyEngagement
      ownerToken="owner"
      projects={[
        {
          appId: 'app-techdata',
          environmentId: 'env-techdata-prod',
          name: 'TechData',
          environment: 'production',
        },
      ]}
    />,
  );
  await screen.findByRole('table');
  fireEvent.click(screen.getByRole('button', { name: 'link existing project' }));
  fireEvent.change(screen.getByLabelText('canonical catalog ID'), {
    target: { value: 'techdata' },
  });
  fireEvent.change(screen.getByLabelText('canonical name'), { target: { value: 'TechData' } });
  fireEvent.change(screen.getByLabelText('public GitHub repository (optional)'), {
    target: { value: 'https://github.com/High-Signal-App/techdata' },
  });
  fireEvent.change(screen.getByLabelText('public hostname (optional)'), {
    target: { value: 'data.highsignal.app' },
  });

  fireEvent.click(screen.getByRole('button', { name: 'declare catalog link' }));
  expect(requestsFor(fetch, '/v1/catalog/import')).toHaveLength(0);

  fireEvent.change(screen.getByLabelText('existing production project'), {
    target: { value: 'app-techdata' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'declare catalog link' }));
  expect(await screen.findByText(/Catalog link declared/)).toBeTruthy();
  const catalogRequest = fetch.mock.calls.find(([input]) =>
    String(input).includes('/v1/catalog/import'),
  );
  expect(catalogRequest).toBeTruthy();
  const payload = JSON.parse(String(catalogRequest?.[1]?.body));
  expect(payload).toEqual({
    schema_version: 1,
    projects: [
      {
        catalog_id: 'techdata',
        name: 'TechData',
        lifecycle: 'active',
        repository: 'https://github.com/High-Signal-App/techdata',
        hostname: 'data.highsignal.app',
        existing_app_id: 'app-techdata',
      },
    ],
  });
  expect(requestsFor(fetch, '/v1/catalog/import')).toHaveLength(1);
});

it('keeps catalog entries when a 200 response does not confirm the submitted link', async () => {
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/v1/catalog/import')
      ? Response.json({ schema_version: 1, projects: [] })
      : responseFor(input),
  );
  vi.stubGlobal('fetch', fetch);
  render(
    <DailyEngagement
      ownerToken="owner"
      projects={[
        {
          appId: 'app-techdata',
          environmentId: 'env-techdata-prod',
          name: 'TechData',
          environment: 'production',
        },
      ]}
    />,
  );
  await screen.findByRole('table');
  fireEvent.click(screen.getByRole('button', { name: 'link existing project' }));
  fireEvent.change(screen.getByLabelText('canonical catalog ID'), {
    target: { value: 'techdata' },
  });
  fireEvent.change(screen.getByLabelText('canonical name'), { target: { value: 'TechData' } });
  fireEvent.change(screen.getByLabelText('existing production project'), {
    target: { value: 'app-techdata' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'declare catalog link' }));

  expect(await screen.findByText(/server did not confirm this exact catalog link/)).toBeTruthy();
  expect((screen.getByLabelText('canonical catalog ID') as HTMLInputElement).value).toBe(
    'techdata',
  );
  expect(screen.queryByText(/Catalog link declared/)).toBeNull();
});

it('preserves a conflicting catalog link and allows the owner to retry', async () => {
  let importAttempts = 0;
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (!String(input).includes('/v1/catalog/import')) return responseFor(input);
    importAttempts += 1;
    return importAttempts === 1
      ? new Response(null, { status: 409 })
      : Response.json({
          schema_version: 1,
          projects: [
            {
              catalog_id: 'techdata',
              app_id: 'app-techdata',
              verification_state: 'declared',
            },
          ],
        });
  });
  vi.stubGlobal('fetch', fetch);
  render(
    <DailyEngagement
      ownerToken="owner"
      projects={[
        {
          appId: 'app-techdata',
          environmentId: 'env-techdata-prod',
          name: 'TechData',
          environment: 'production',
        },
      ]}
    />,
  );
  await screen.findByRole('table');
  fireEvent.click(screen.getByRole('button', { name: 'link existing project' }));
  fireEvent.change(screen.getByLabelText('canonical catalog ID'), {
    target: { value: 'techdata' },
  });
  fireEvent.change(screen.getByLabelText('canonical name'), { target: { value: 'techdata' } });
  fireEvent.change(screen.getByLabelText('existing production project'), {
    target: { value: 'app-techdata' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'declare catalog link' }));
  expect(await screen.findByText(/already linked and cannot be changed/)).toBeTruthy();
  expect((screen.getByLabelText('canonical catalog ID') as HTMLInputElement).value).toBe(
    'techdata',
  );
  fireEvent.click(screen.getByRole('button', { name: 'declare catalog link' }));
  expect(await screen.findByText(/Catalog link declared/)).toBeTruthy();
  expect(requestsFor(fetch, '/v1/catalog/import')).toHaveLength(2);
});

it('aborts a pending catalog link when the owner changes and ignores its late response', async () => {
  let completeImport: ((response: Response) => void) | undefined;
  let importSignal: AbortSignal | undefined;
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes('/v1/catalog/import')) return Promise.resolve(responseFor(input));
    importSignal = init?.signal as AbortSignal;
    return new Promise<Response>((resolve) => {
      completeImport = resolve;
    });
  });
  vi.stubGlobal('fetch', fetch);
  const projects = [
    {
      appId: 'app-techdata',
      environmentId: 'env-techdata-prod',
      name: 'TechData',
      environment: 'production' as const,
    },
  ];
  const view = render(<DailyEngagement ownerToken="owner-one" projects={projects} />);
  await screen.findByRole('table');
  fireEvent.click(screen.getByRole('button', { name: 'link existing project' }));
  fireEvent.change(screen.getByLabelText('canonical catalog ID'), {
    target: { value: 'techdata' },
  });
  fireEvent.change(screen.getByLabelText('canonical name'), { target: { value: 'techdata' } });
  fireEvent.change(screen.getByLabelText('existing production project'), {
    target: { value: 'app-techdata' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'declare catalog link' }));
  await waitFor(() => expect(importSignal).toBeTruthy());

  view.rerender(<DailyEngagement ownerToken="owner-two" projects={projects} />);
  expect(importSignal?.aborted).toBe(true);
  await act(async () => {
    completeImport?.(
      Response.json({
        schema_version: 1,
        projects: [
          {
            catalog_id: 'techdata',
            app_id: 'app-techdata',
            verification_state: 'declared',
          },
        ],
      }),
    );
  });
  expect(requestsFor(fetch, '/v1/catalog/import')).toHaveLength(1);
  expect(screen.queryByText(/Catalog link declared/)).toBeNull();
});

it('blocks catalog linking when the imported catalog is at capacity', async () => {
  const fullBriefing = {
    ...briefing,
    products: Array.from({ length: 60 }, (_, index) => ({
      ...briefing.products[0],
      app_id: `app-${index}`,
      catalog_id: `product-${index}`,
    })),
  };
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/portfolio-briefing')
      ? Response.json(fullBriefing)
      : responseFor(input),
  );
  vi.stubGlobal('fetch', fetch);
  render(
    <DailyEngagement
      ownerToken="owner"
      projects={[
        {
          appId: 'app-techdata',
          environmentId: 'env-techdata-prod',
          name: 'TechData',
          environment: 'production',
        },
      ]}
    />,
  );
  await screen.findByRole('table');
  fireEvent.click(screen.getByRole('button', { name: 'link existing project' }));
  expect(screen.getByText(/reporting catalog is at capacity/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'declare catalog link' })).toHaveProperty(
    'disabled',
    true,
  );
  expect(requestsFor(fetch, '/v1/catalog/import')).toHaveLength(0);
});

it.each(['unknown', 'not_applicable'])(
  'counts positive capture receipts with %s applicability across the summary and both ledgers',
  async (applicability) => {
    const daily = {
      ...report,
      products: [
        {
          ...report.products[0],
          feedback_submitted: 1,
          newsletter_joins: 2,
          newsletter_applicability: applicability,
          waitlist_joins: 4,
          waitlist_applicability: applicability,
        },
      ],
      product_count: 1,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
      ),
    );
    render(<DailyEngagement ownerToken="owner" />);
    const table = await screen.findByRole('table');
    const summary = screen.getByText('confirmed responses').parentElement!;
    expect(within(summary).getByText('7')).toBeTruthy();
    const atlas = within(table).getByText('atlas').closest('tr')!;
    expect(within(atlas).getByText('7')).toBeTruthy();
    const mobile = screen.getByRole('list', { name: 'Portfolio project ledger' });
    expect(
      within(within(mobile).getByText('replies + joins').parentElement!).getByText('7'),
    ).toBeTruthy();
  },
);

it.each([
  ['unknown', 'unknown'],
  ['not_applicable', 'not applicable'],
  ['applicable', '0'],
])(
  'preserves %s capture zero semantics without inventing positive receipts',
  async (applicability, label) => {
    const daily = {
      ...report,
      products: [
        {
          ...report.products[0],
          feedback_submitted: null,
          feedback_applicability: applicability,
          newsletter_joins: 0,
          newsletter_applicability: applicability,
          waitlist_joins: 0,
          waitlist_applicability: applicability,
        },
      ],
      product_count: 1,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
      ),
    );
    render(<DailyEngagement ownerToken="owner" />);
    await screen.findByRole('table');
    const summary = screen.getByText('confirmed responses').parentElement!;
    expect(
      within(summary).getByText(applicability === 'applicable' ? '0' : 'unknown'),
    ).toBeTruthy();
    const mobile = screen.getByRole('list', { name: 'Portfolio project ledger' });
    expect(within(mobile).getByText('replies + joins').parentElement?.textContent).toContain(label);
  },
);

it('shows unsupported response metrics as not applicable without hiding real feedback', async () => {
  const daily = {
    ...report,
    products: report.products.map((product, index) => ({
      ...product,
      feedback_submitted: index === 0 ? 2 : null,
      feedback_applicability: 'not_applicable',
      newsletter_joins: 0,
      newsletter_applicability: 'not_applicable',
      waitlist_joins: 0,
      waitlist_applicability: 'not_applicable',
    })),
  };
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
  );
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  const table = await screen.findByRole('table');
  const atlas = within(table).getByText('atlas').closest('tr')!;
  const beacon = within(table).getByText('beacon').closest('tr')!;
  expect(within(atlas).getByText('feedback').parentElement?.textContent).toContain('2');
  expect(within(beacon).getByText('feedback').parentElement?.textContent).toContain(
    'not applicable',
  );
  const mobile = screen.getByRole('list', { name: 'Portfolio project ledger' });
  expect(within(mobile).getAllByText('replies + joins')[1]?.parentElement?.textContent).toContain(
    'not applicable',
  );
  expect(within(beacon).getByText('newsletter').parentElement?.textContent).toContain(
    'not applicable',
  );
  expect(within(beacon).getByText('waitlist').parentElement?.textContent).toContain(
    'not applicable',
  );
  expect(requestsFor(fetch, '/daily-engagement')[0]).toContain('feedback_applicability=1');
});

it('makes every breakout available when more than two projects grow', async () => {
  const products = [0, 1, 2].map((index) => ({
    ...report.products[0],
    app_id: `growth-${index}`,
    catalog_id: `growth-${index}`,
    name: `Growing product ${index}`,
    browser_visitors: 30 + index * 10,
  }));
  const daily = { ...report, product_count: products.length, products };
  const insights = {
    ...briefing,
    products: products.map((product) => ({
      ...briefing.products[0],
      app_id: product.app_id,
      catalog_id: product.catalog_id,
      name: product.name,
      previous_browser_visitors: 10,
      browser_change: product.browser_visitors - 10,
      breakout: true,
    })),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).includes('/portfolio-briefing') ? insights : daily),
    ),
  );
  render(<DailyEngagement ownerToken="owner" />);
  const expand = await screen.findByRole('button', { name: 'show all 3 breakouts' });
  expect(screen.getAllByText('growth', { exact: true })).toHaveLength(2);
  fireEvent.click(expand);
  expect(screen.getAllByText('growth', { exact: true })).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'show the top two' }));
  expect(screen.getAllByText('growth', { exact: true })).toHaveLength(2);
});

it('labels missing health coverage separately from measured issue count', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => responseFor(input)),
  );
  render(<DailyEngagement ownerToken="owner" attentionItems={[]} />);
  await screen.findByRole('table');
  expect(screen.queryByText('no measured issues')).toBeNull();
  expect(screen.getByText('coverage unknown · latest 24 hours')).toBeTruthy();
});

it('does not claim a clear health result before measurements arrive', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => responseFor(input)),
  );
  const { rerender } = render(
    <DailyEngagement
      ownerToken="owner"
      attentionItems={[]}
      healthCoverage={{ measured: 0, applicable: 2, total: 2 }}
    />,
  );
  await screen.findByRole('table');
  expect(screen.queryByText('no measured issues')).toBeNull();
  rerender(
    <DailyEngagement
      ownerToken="owner"
      attentionItems={[]}
      healthCoverage={{ measured: 2, applicable: 2, total: 2 }}
    />,
  );
  expect(screen.getByText('no measured issues')).toBeTruthy();
});

it('times out a hung source response body without blocking the daily report, then retries', async () => {
  vi.useFakeTimers();
  let portfolioRequests = 0;
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!String(input).includes('/portfolio-briefing'))
      return Promise.resolve(Response.json(report));
    portfolioRequests += 1;
    if (portfolioRequests > 1) return Promise.resolve(Response.json(briefing));
    const signal = init?.signal;
    const response = {
      ok: true,
      json: () =>
        new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    } as Response;
    return Promise.resolve(response);
  });
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  await flushPromises();
  await act(async () => vi.advanceTimersByTimeAsync(10_001));
  expect(screen.getByRole('table')).toBeTruthy();
  expect(screen.getByText('2 in scope')).toBeTruthy();
  expect(screen.getByText(/sources and comparisons unavailable/)).toBeTruthy();
  expect(screen.getByRole('table')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'retry insights' }));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(
    screen.getByRole('button', { name: 'Filter projects by Google source for 2026-09-27' }),
  ).toBeTruthy();
});

it('shows a retryable daily-report error without losing selected date behavior', async () => {
  const dailyResponses: Response[] = [new Response(null, { status: 503 }), Response.json(report)];
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/portfolio-briefing')
      ? Response.json(briefing)
      : (dailyResponses.shift() ?? Response.json(report)),
  );
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('503');
  fireEvent.click(screen.getByRole('button', { name: 'retry daily report' }));
  await waitFor(() => expect(screen.getByText('2 in scope')).toBeTruthy());
});

it('keeps pending pageviews distinct from an unavailable source aggregate', async () => {
  let finishSources: (response: Response) => void = () => {};
  const fetch = vi.fn((input: RequestInfo | URL): Promise<Response> =>
    String(input).includes('/portfolio-briefing')
      ? new Promise((resolve) => {
          finishSources = resolve;
        })
      : Promise.resolve(Response.json(report)),
  );
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  const summary = await screen.findByRole('region', { name: 'Selected day summary' });
  expect(within(summary).getByRole('status', { name: 'Loading browser pageviews' })).toBeTruthy();
  expect(within(summary).queryByText('source aggregate unavailable')).toBeNull();

  await act(async () => finishSources(Response.json(briefing)));
  await waitFor(() => expect(within(summary).getByText('100')).toBeTruthy());
  expect(within(summary).queryByRole('status', { name: 'Loading browser pageviews' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'bots' }));
  expect(within(summary).getByRole('status', { name: 'Loading bot pageviews' })).toBeTruthy();
  expect(within(summary).queryByText('source aggregate unavailable')).toBeNull();
  await waitFor(() =>
    expect(requestsFor(fetch, '/portfolio-briefing').at(-1)).toContain('traffic=bots'),
  );
  await act(async () => finishSources(new Response(null, { status: 503 })));
  await waitFor(() =>
    expect(within(summary).getByText('source aggregate unavailable')).toBeTruthy(),
  );
  expect(within(summary).queryByRole('status', { name: 'Loading bot pageviews' })).toBeNull();
});

it('applies the Non-bot / Bots / All selection to pageviews, sources, breakouts and rows', async () => {
  const bots = {
    ...briefing,
    traffic: 'bots' as const,
    products: briefing.products.map((product) => ({
      ...product,
      pageviews: product.pageviews === null ? null : 9,
      top_sources: product.pageviews === null ? [] : [{ name: 'bing.com', pageviews: 9, share: 1 }],
      previous_browser_visitors: null,
      browser_change: null,
      breakout: false,
      comparison_reason: 'Bot counters keep no browser identity, so bot traffic has no breakouts.',
    })),
    sources: [{ name: 'bing.com', pageviews: 9, share: 1 }],
    comparison_note: 'Bot counters keep no browser identity, so bot traffic has no breakouts.',
  };
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.includes('/portfolio-briefing')) return Response.json(report);
    return Response.json(url.includes('traffic=bots') ? bots : briefing);
  });
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  await screen.findByRole('table');
  await waitFor(() =>
    expect(requestsFor(fetch, '/portfolio-briefing')[0]).toContain('traffic=non_bot'),
  );
  expect(screen.getByRole('button', { name: 'non-bot' })).toHaveAttribute('aria-pressed', 'true');

  fireEvent.click(screen.getByRole('button', { name: 'bots' }));
  await screen.findByText('bot pageviews');
  expect(requestsFor(fetch, '/portfolio-briefing').at(-1)).toContain('traffic=bots');
  expect(screen.getByText('no comparable breakouts for this day')).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Filter projects by Bing source for 2026-09-27' }),
  ).toBeTruthy();
  const table = screen.getByRole('table');
  expect(within(table).getAllByText('not retained').length).toBeGreaterThan(0);
  expect(within(table).getByText('9')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'all' }));
  await waitFor(() =>
    expect(requestsFor(fetch, '/portfolio-briefing').at(-1)).toContain('traffic=all'),
  );
});

const briefing = {
  date: '2026-09-27',
  timezone: 'Asia/Kolkata',
  traffic: 'non_bot' as const,
  generated_at: Date.UTC(2026, 8, 28),
  products: [
    {
      app_id: 'app-atlas',
      catalog_id: 'atlas',
      name: 'Atlas',
      pageviews: 100,
      top_sources: [{ name: 'google.com', pageviews: 48, share: 0.48 }],
      sources_status: 'measured',
      source_estimated: false,
      previous_browser_visitors: 10,
      browser_change: 2,
      breakout: true,
      comparison_reason: 'Comparable day',
    },
    {
      app_id: 'app-beacon',
      catalog_id: 'beacon',
      name: 'Beacon',
      pageviews: null,
      top_sources: [],
      sources_status: 'not_applicable',
      source_estimated: false,
      previous_browser_visitors: null,
      browser_change: null,
      breakout: false,
      comparison_reason: 'No browser surface',
    },
  ],
  sources: [
    { name: 'google.com', pageviews: 48, share: 0.48 },
    { name: 'No referrer', pageviews: 52, share: 0.52 },
  ],
  comparison_note: 'Comparable coverage for Atlas only.',
  filter_note: 'Referrer values follow the canonical source filter.',
};

const report = {
  schema: 'app-health.daily-engagement.v1',
  schema_version: 1,
  generated_at: Date.UTC(2026, 8, 28),
  date: '2026-09-27',
  timezone: 'Asia/Kolkata',
  from: Date.UTC(2026, 8, 27),
  to: Date.UTC(2026, 8, 28),
  product_count: 2,
  sampled: true,
  notes: [
    'No qualified primary CTA events are reportable for 2026-09-27; counts are unknown.',
    'Native sessions count only observed, unsampled native heartbeats; missing or sampled rows are unknown. API activity is unknown. Browser visitors count recognized browsers, not people.',
  ],
  products: [
    {
      catalog_id: 'atlas',
      app_id: 'app-atlas',
      name: 'Atlas',
      browser_visitors: 12,
      browser_visitors_applicability: 'applicable',
      cta_events: [
        { name: 'download_opened', count: 1, unique_browsers: 1, estimated: false },
        { name: 'signup_clicked', count: 20, unique_browsers: null, estimated: true },
      ],
      cta_status: 'measured',
      feedback_submitted: 0,
      newsletter_joins: null,
      newsletter_applicability: 'applicable',
      waitlist_joins: 2,
      waitlist_applicability: 'applicable',
      native_sessions: 3,
      native_sessions_applicability: 'applicable',
      api_activity: null,
      server_requests_applicability: 'applicable',
      freshness: { browser_last_seen: null, log_last_seen: null },
      coverage: 'partial',
    },
    {
      catalog_id: 'beacon',
      app_id: 'app-beacon',
      name: 'Beacon',
      browser_visitors: null,
      browser_visitors_applicability: 'not_applicable',
      cta_events: [],
      cta_status: 'not_applicable',
      feedback_submitted: null,
      newsletter_joins: null,
      newsletter_applicability: 'not_applicable',
      waitlist_joins: 0,
      waitlist_applicability: 'not_applicable',
      native_sessions: null,
      native_sessions_applicability: 'not_applicable',
      api_activity: null,
      server_requests_applicability: 'not_applicable',
      freshness: { browser_last_seen: null, log_last_seen: null },
      coverage: 'unknown',
    },
  ],
};

it('inspects private reach, database zeros and absent definitions without a second daily read', async () => {
  const daily = structuredClone(report);
  Object.assign(daily.products[0], {
    catalog_id: 'live',
    primary_coverage: {
      metric: 'Bucket list items saved',
      source: 'Product database',
      status: 'observed',
      total: 0,
    },
  });
  Object.assign(daily.products[1], { catalog_id: 'pace', native_sessions: 3 });
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
  );
  vi.stubGlobal('fetch', fetch);
  render(<DailyEngagement ownerToken="owner" />);
  const panel = within(await screen.findByRole('region', { name: 'Daily action coverage' }));
  fireEvent.click(panel.getByRole('button', { name: /Reported/ }));
  expect(panel.getByRole('list').textContent).toContain('0Bucket list items saved');
  fireEvent.click(panel.getByRole('button', { name: /Reach only/ }));
  expect(panel.getByRole('list').textContent).toContain('3 native sessions');
  expect(panel.getByRole('list').textContent).not.toContain('Bucket list');
  fireEvent.click(panel.getByRole('button', { name: /Reach only/ }));
  expect(panel.queryByRole('list')).toBeNull();
  expect(requestsFor(fetch, '/daily-engagement')).toHaveLength(1);
});

it('keeps successful provider totals on their UTC day outside the India-day sum', async () => {
  const daily = structuredClone(report);
  Object.assign(daily.products[0], {
    catalog_id: 'free-ai',
    primary_coverage: {
      metric: 'Recorded successful gateway requests (includes automation)',
      source: 'UTC totals only',
      status: 'observed',
      total: 77,
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).includes('/portfolio-briefing') ? briefing : daily),
    ),
  );
  render(<DailyEngagement ownerToken="owner" />);
  expect(
    await screen.findAllByText(
      '77 UTC · Recorded successful gateway requests (includes automation)',
    ),
  ).toHaveLength(2);
  expect(screen.getByText('primary action events').parentElement?.textContent).toContain('unknown');
});
