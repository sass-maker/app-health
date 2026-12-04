import { CatalogSync } from './CatalogSync.js';
import { useCallback, useMemo, useState, type ReactElement } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  CircleDashed,
  RefreshCw,
  Search,
  ShieldAlert,
} from 'lucide-react';
import { CartesianGrid, ReferenceLine, Scatter, ScatterChart, XAxis, YAxis, ZAxis } from 'recharts';
import type {
  BrowserSummary,
  DailyEngagementReportV1,
  WorkspaceHealthEnvironmentV1,
  WorkspaceEndpointStateV1,
} from '@app-health/contracts';
import {
  DEGRADED_ERROR_RATE,
  DEGRADED_P95_MS,
  INSUFFICIENT_DATA_MIN_REQUESTS,
  UNHEALTHY_ERROR_RATE,
  UNHEALTHY_P95_MS,
} from '@app-health/contracts';
import { Badge } from '@saas-maker/ui/components/badge';
import { Button } from '@saas-maker/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@saas-maker/ui/components/card';
import { ChartContainer } from './components/ui/chart.js';
import { Input } from '@saas-maker/ui/components/input';
import { DataTable, type DataColumn } from './components/ResourceTable.js';
import { FilterBar } from '@saas-maker/ui/blocks/filter-bar';
import { EmptyState } from '@saas-maker/ui/components/empty-state';
import { ErrorState } from '@saas-maker/ui/components/error-state';
import { CardSkeleton } from '@saas-maker/ui/blocks/skeletons';
import { useWorkspaceAnalytics, useWorkspaceHealth } from './useAnalytics.js';
import { DailyEngagement } from './DailyEngagement.js';
import { OwnerAlertFeed } from './OwnerAlertFeed.js';
import { MonitoringCoverage } from './MonitoringCoverage.js';

interface ProjectsViewProject {
  appId: string;
  environmentId: string;
  name: string;
  environment: string;
  catalog?: import('@app-health/contracts').CatalogMetadata;
}

interface ProjectsViewProps {
  projects: ProjectsViewProject[];
  ownerToken: string;
  onOpen: (
    project: ProjectsViewProject,
    focus?: 'analytics' | 'events' | 'backend',
    source?: string,
    date?: string,
  ) => void;
}

type AnalyticsProject = BrowserSummary['projects'][number];
type HealthEnvironment = WorkspaceHealthEnvironmentV1;

interface WatchtowerRow {
  project: ProjectsViewProject;
  analytics?: AnalyticsProject;
  health?: HealthEnvironment;
  serverRequestsApplicability?: DailyEngagementReportV1['products'][number]['server_requests_applicability'];
}

function endpointNotApplicable(row: WatchtowerRow): boolean {
  const endpoints = row.health?.endpoints;
  return (
    row.serverRequestsApplicability === 'not_applicable' &&
    !endpoints?.metrics &&
    endpoints?.last_received_at == null &&
    (endpoints?.state === 'unconfigured' || endpoints?.state === 'waiting')
  );
}

function reportServerApplicability(
  report: DailyEngagementReportV1 | null,
): Map<string, WatchtowerRow['serverRequestsApplicability']> {
  return new Map(
    report?.products.map((product) => [product.app_id, product.server_requests_applicability]) ??
      [],
  );
}

const number = (value: number) => value.toLocaleString();
const percent = (value: number) => `${(value * 100).toFixed(value < 0.01 ? 1 : 0)}%`;

const stateLabels: Record<WorkspaceEndpointStateV1, string> = {
  connected: 'connected',
  stale: 'stale',
  waiting: 'waiting',
  revoked: 'key revoked',
  unconfigured: 'not configured',
};

function age(timestamp: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function Freshness({ timestamp, now }: { timestamp: number | null | undefined; now: number }) {
  if (timestamp == null) return <span className="text-muted-foreground">never received</span>;
  const date = new Date(timestamp);
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {age(timestamp, now)}
    </time>
  );
}

function severity(row: WatchtowerRow): number {
  const health = row.health;
  if (!health) return 7;
  if (health.endpoints.metrics?.health_state === 'unhealthy') return 0;
  if (health.endpoints.state === 'revoked') return 1;
  if (health.endpoints.metrics?.health_state === 'degraded') return 2;
  return 7;
}

function requestIssueLabel(level: 'unhealthy' | 'degraded', errors: boolean, slow: boolean) {
  if (level === 'unhealthy') {
    if (errors && slow) return 'high 5xx and slow requests';
    if (errors) return 'high 5xx error rate';
    return 'slow requests';
  }
  if (errors && slow) return 'elevated 5xx and latency';
  if (errors) return 'elevated 5xx error rate';
  return 'elevated request latency';
}

function attentionLabel(row: WatchtowerRow): string {
  const endpoints = row.health?.endpoints;
  if (!endpoints) return 'health has not loaded';
  const metrics = endpoints.metrics;
  if (metrics?.health_state === 'unhealthy') {
    if (metrics.successes_at_edge) return 'slow captured requests';
    const errors = metrics.error_rate >= UNHEALTHY_ERROR_RATE;
    const slow = metrics.p95_ms >= UNHEALTHY_P95_MS;
    return requestIssueLabel('unhealthy', errors, slow);
  }
  if (endpoints.state === 'revoked') return 'ingest key revoked';
  if (metrics?.health_state === 'degraded') {
    if (metrics.successes_at_edge) return 'slow captured requests';
    const errors = metrics.error_rate >= DEGRADED_ERROR_RATE;
    const slow = metrics.p95_ms >= DEGRADED_P95_MS;
    return requestIssueLabel('degraded', errors, slow);
  }
  if (endpoints.state === 'stale') return 'endpoint data is stale';
  if (endpoints.state === 'waiting') return 'waiting for endpoint data';
  if (endpoints.state === 'unconfigured') return 'endpoint monitoring not configured';
  return 'healthy';
}

function isAttention(row: WatchtowerRow): boolean {
  return severity(row) < 7;
}

function statusBadge(row: WatchtowerRow) {
  const endpoints = row.health?.endpoints;
  if (endpointNotApplicable(row)) return <Badge variant="secondary">not applicable</Badge>;
  if (!endpoints) return <Badge variant="outline">unknown</Badge>;
  const requestHealth = endpoints.metrics?.health_state;
  if (requestHealth === 'unhealthy')
    return (
      <Badge variant="destructive" className="transition-none">
        unhealthy
      </Badge>
    );
  if (requestHealth === 'degraded')
    return <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-300">degraded</Badge>;
  if (endpoints.state !== 'connected')
    return <Badge variant="outline">{stateLabels[endpoints.state]}</Badge>;
  if (endpoints.metrics?.successes_at_edge)
    return <Badge variant="secondary">public successes counted at edge</Badge>;
  if (requestHealth === 'healthy')
    return (
      <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">healthy</Badge>
    );
  if (endpoints.metrics && endpoints.metrics.request_count >= INSUFFICIENT_DATA_MIN_REQUESTS)
    return <Badge variant="secondary">latency uncertain</Badge>;
  return <Badge variant="secondary">low volume</Badge>;
}

function WatchtowerTotals({ rows, healthReady }: { rows: WatchtowerRow[]; healthReady: boolean }) {
  const metrics = rows.flatMap((row) =>
    row.health?.endpoints.metrics ? [row.health.endpoints.metrics] : [],
  );
  const requests = metrics.reduce((sum, item) => sum + item.request_count, 0);
  const complete = metrics.filter((item) => !item.successes_at_edge);
  const measured = complete.reduce((sum, item) => sum + item.request_count, 0);
  const errors = complete.reduce((sum, item) => sum + item.error_count, 0);
  const cells = [
    {
      label: 'tracked apps',
      value: new Set(rows.map((row) => row.project.appId)).size,
      note: `${rows.length} environments in inventory`,
      color: 'var(--chart-3)',
    },
    {
      label: 'requests',
      value: metrics.length ? requests : null,
      note: 'measured · last 24 hours',
      color: 'var(--chart-1)',
    },
    {
      label: 'request error rate',
      value: measured ? percent(errors / measured) : complete.length ? '0%' : null,
      note:
        complete.length === metrics.length
          ? '5xx responses · last 24 hours'
          : 'complete request coverage only · last 24 hours',
      color: 'var(--chart-4)',
    },
    {
      label: 'request issues',
      value: healthReady ? rows.filter(isAttention).length : null,
      note: 'measured latency, 5xx, or revoked key',
      color: 'var(--chart-2)',
    },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4" aria-label="Watchtower totals">
      {cells.map((cell) => (
        <Card
          key={cell.label}
          className="border-t-2 py-0 shadow-none"
          style={{ borderTopColor: cell.color }}
        >
          <CardContent className="p-5">
            <p className="text-xs font-medium text-muted-foreground">{cell.label}</p>
            <p className="mt-3 text-3xl font-semibold tabular-nums tracking-tight">
              {cell.value == null
                ? '—'
                : typeof cell.value === 'number'
                  ? number(cell.value)
                  : cell.value}
            </p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{cell.note}</p>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function AttentionQueue({
  rows,
  onOpen,
  healthReady,
}: {
  rows: WatchtowerRow[];
  onOpen: ProjectsViewProps['onOpen'];
  healthReady: boolean;
}) {
  const attention = rows
    .filter(isAttention)
    .sort((left, right) => severity(left) - severity(right));
  return (
    <Card className="self-start gap-0 py-0 shadow-none">
      <CardHeader className="border-b px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-sm">
              <ShieldAlert className="size-4 text-amber-500" /> request issues
            </CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">measured issues first</p>
          </div>
          <Badge variant={attention.length ? 'outline' : 'secondary'}>
            {healthReady ? attention.length : '—'}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {!healthReady ? (
          <p className="p-6 text-sm text-muted-foreground">
            request health is unavailable. retry to check for issues.
          </p>
        ) : attention.length ? (
          <ol className="divide-y">
            {attention.slice(0, 6).map((row) => (
              <li key={`${row.project.appId}:${row.project.environmentId}`}>
                <button
                  type="button"
                  className="flex w-full items-center gap-3 px-5 py-3.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onOpen(row.project)}
                >
                  <AlertTriangle className="size-4 shrink-0 text-amber-500" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{row.project.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {row.project.environment} · {attentionLabel(row)}
                    </span>
                  </span>
                  {statusBadge(row)}
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <div className="flex items-center gap-3 p-6 text-sm text-muted-foreground">
            <CheckCircle2 className="size-5 text-emerald-500" /> no measured request issues in the
            current inventory.
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ReliabilityField({ rows }: { rows: WatchtowerRow[] }) {
  const points = rows.flatMap((row) => {
    const metrics = row.health?.endpoints.metrics;
    if (!metrics || metrics.successes_at_edge) return [];
    return [
      {
        name: `${row.project.name} · ${row.project.environment}`,
        latency: metrics.p95_ms,
        errors: metrics.error_rate * 100,
        requests: metrics.request_count,
        fill:
          metrics.health_state === 'unhealthy'
            ? 'var(--destructive)'
            : metrics.health_state === 'degraded'
              ? 'var(--chart-4)'
              : 'var(--chart-2)',
      },
    ];
  });
  return (
    <Card className="gap-0 py-0 shadow-none">
      <CardHeader className="border-b px-5 py-4">
        <CardTitle className="text-sm">reliability field</CardTitle>
        <p className="text-xs text-muted-foreground">
          p95 histogram upper bound against 5xx rate · bubble size is request volume
        </p>
      </CardHeader>
      <CardContent className="p-4">
        {points.length ? (
          <>
            <ChartContainer
              config={{ requests: { label: 'requests', color: 'var(--chart-1)' } }}
              className="min-h-64 w-full"
            >
              <ScatterChart margin={{ top: 12, right: 18, bottom: 8, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis type="number" dataKey="latency" name="p95 latency" unit="ms" />
                <YAxis type="number" dataKey="errors" name="5xx rate" unit="%" width={42} />
                <ZAxis type="number" dataKey="requests" range={[50, 360]} />
                <ReferenceLine x={1000} stroke="var(--chart-4)" strokeDasharray="4 4" />
                <ReferenceLine y={1} stroke="var(--chart-4)" strokeDasharray="4 4" />
                <Scatter data={points} shape="circle" />
              </ScatterChart>
            </ChartContainer>
            <ul className="sr-only" aria-label="Reliability field values">
              {points.map((point) => (
                <li key={point.name}>
                  {point.name}: {point.requests} requests, {point.errors.toFixed(1)}% errors, ≤{' '}
                  {point.latency.toLocaleString()}ms p95 histogram upper bound
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
            <CircleDashed className="size-4" /> no measured requests in this window
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const inventoryBaseColumns: DataColumn<WatchtowerRow>[] = [
  {
    id: 'project',
    header: 'project',
    value: (row) => row.project.name,
    sortable: false,
    hideable: false,
    className: 'h-14',
    minWidth: '12rem',
    cell: (row) => {
      return (
        <div className="pl-5">
          <p className="font-medium">{row.project.name}</p>
          <p className="text-xs text-muted-foreground">{row.project.environment}</p>
          {row.project.catalog ? (
            <p className="mt-1 text-xs text-muted-foreground break-words">
              {row.project.catalog.kind} · {row.project.catalog.future_form} ·{' '}
              {row.project.catalog.auth_model}
            </p>
          ) : null}
        </div>
      );
    },
  },
  {
    id: 'browser',
    header: 'browser usage · 24h',
    value: (row) => row.analytics?.pageviews,
    sortable: false,
    hideable: false,
    className: 'h-14',
    minWidth: '9rem',
    cell: (row) => {
      return (
        <div className="">
          {row.analytics ? (
            <>
              <span className="font-medium tabular-nums">{number(row.analytics.pageviews)}</span>
              <span className="ml-1 text-xs text-muted-foreground">views</span>
            </>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </div>
      );
    },
  },
  {
    id: 'health',
    header: 'request health · 24h',
    value: () => null,
    sortable: false,
    hideable: false,
    className: 'h-14',
    minWidth: '9rem',
    cell: (row) => {
      return (
        <div className="">
          <div className="flex items-center gap-2">
            {statusBadge(row)}
            {row.health?.endpoints.metrics ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {row.health.endpoints.metrics.successes_at_edge
                  ? number(row.health.endpoints.metrics.error_count) + ' captured 5xx'
                  : number(row.health.endpoints.metrics.request_count) + ' requests'}
              </span>
            ) : null}
          </div>
        </div>
      );
    },
  },
];

function inventoryColumns(
  now: number,
  onOpen: ProjectsViewProps['onOpen'],
): DataColumn<WatchtowerRow>[] {
  return [
    ...inventoryBaseColumns,
    {
      id: 'freshness',
      header: 'endpoint freshness',
      value: (row) => row.health?.endpoints.last_received_at,
      sortable: false,
      hideable: false,
      className: 'h-14',
      minWidth: '9rem',
      cell: (row) => {
        return (
          <div className="text-xs">
            {endpointNotApplicable(row) ? (
              <span className="text-muted-foreground">not applicable</span>
            ) : (
              <Freshness timestamp={row.health?.endpoints.last_received_at} now={now} />
            )}
          </div>
        );
      },
    },
    {
      id: 'open',
      header: 'open',
      value: () => null,
      sortable: false,
      hideable: false,
      className: 'h-14',
      minWidth: '9rem',
      cell: (row) => {
        return (
          <div className="pr-5 text-right">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpen(row.project)}>
              open <ArrowUpRight className="size-3.5" />
            </Button>
          </div>
        );
      },
    },
  ];
}

function InventoryTable({
  rows,
  now,
  onOpen,
  loading,
}: {
  rows: WatchtowerRow[];
  now: number;
  onOpen: ProjectsViewProps['onOpen'];
  loading: boolean;
}) {
  const columns = inventoryColumns(now, onOpen);
  return (
    <CardContent className="p-0">
      <DataTable
        label="Complete inventory"
        columns={columns}
        data={rows}
        loading={loading}
        skeletonRows={rows.length}
        getRowId={(row) => `${row.project.appId}:${row.project.environmentId}`}
        pageSize={Math.max(1, rows.length)}
        maxHeight="none"
        empty={<EmptyState title="no environments match this view." />}
      />
    </CardContent>
  );
}

function coverageLabel(rows: WatchtowerRow[], healthReady: boolean): string {
  if (!healthReady) return `${rows.length} workspace environments · endpoint coverage unavailable`;
  const coverage = rows.reduce(
    (counts, row) => {
      if (endpointNotApplicable(row)) {
        counts.notApplicable += 1;
        return counts;
      }
      const state = row.health?.endpoints.state;
      if (state === 'connected') counts.connected += 1;
      else if (state === 'stale') counts.stale += 1;
      else if (state === 'waiting') counts.waiting += 1;
      else if (state === 'unconfigured') counts.unconfigured += 1;
      else if (state === 'revoked') counts.revoked += 1;
      else if (!state) counts.unavailable += 1;
      return counts;
    },
    {
      connected: 0,
      stale: 0,
      waiting: 0,
      unconfigured: 0,
      revoked: 0,
      unavailable: 0,
      notApplicable: 0,
    },
  );
  return `${rows.length} workspace environments · ${coverage.connected} connected · ${coverage.waiting} waiting for data · ${coverage.unconfigured} unconfigured · ${coverage.notApplicable} not applicable · ${coverage.stale} stale · ${coverage.revoked} revoked · ${coverage.unavailable} unavailable`;
}

function Inventory({
  rows,
  now,
  onOpen,
  healthReady,
  loading,
}: {
  rows: WatchtowerRow[];
  now: number;
  onOpen: ProjectsViewProps['onOpen'];
  healthReady: boolean;
  loading: boolean;
}) {
  const [query, setQuery] = useState('');
  const [attentionOnly, setAttentionOnly] = useState(false);
  const summary = coverageLabel(rows, healthReady);
  const filtered = rows.filter((row) => {
    const matches = `${row.project.name} ${row.project.environment}`
      .toLowerCase()
      .includes(query.trim().toLowerCase());
    return matches && (!attentionOnly || isAttention(row));
  });
  return (
    <Card className="gap-0 py-0 shadow-none">
      <CardHeader className="gap-4 border-b px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <CardTitle className="text-sm">complete inventory</CardTitle>
          <p className="mt-1 text-xs text-muted-foreground">{summary}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            workspace environments can include products that are not linked to the daily report.
            products without a server endpoint do not need endpoint monitoring.
          </p>
        </div>
        <FilterBar className="flex-col sm:flex-row">
          <label className="relative min-w-60">
            <Search
              className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <span className="sr-only">Search inventory</span>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="search projects"
              className="pl-9"
            />
          </label>
          <Button
            type="button"
            variant={attentionOnly ? 'secondary' : 'outline'}
            onClick={() => setAttentionOnly((value) => !value)}
            aria-pressed={attentionOnly}
          >
            request issues only
          </Button>
        </FilterBar>
      </CardHeader>
      <InventoryTable rows={filtered} now={now} onOpen={onOpen} loading={loading} />
    </Card>
  );
}

function EmptyProjectsView({ ownerToken }: { ownerToken: string }) {
  return (
    <section aria-labelledby="projects-title" className="mx-auto w-full max-w-6xl space-y-6">
      <CatalogSync ownerToken={ownerToken} />
      <Card className="shadow-none">
        <CardContent className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
          <h2 id="projects-title" className="text-lg font-semibold tracking-tight">
            no projects yet
          </h2>
          <p className="max-w-md text-sm text-muted-foreground">
            add an environment to start watching usage and request health.
          </p>
        </CardContent>
      </Card>
    </section>
  );
}

interface RequestHealthSectionProps {
  rows: WatchtowerRow[];
  health: ReturnType<typeof useWorkspaceHealth>;
  analytics: ReturnType<typeof useWorkspaceAnalytics>;
  loading: boolean;
  error: string;
  onOpen: ProjectsViewProps['onOpen'];
}

function RequestHealthSection(props: RequestHealthSectionProps): ReactElement {
  const { rows, health, analytics, loading, error, onOpen } = props;
  const healthReady = Boolean(health.data);
  return (
    <section aria-labelledby="request-health-title" className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h3 id="request-health-title" className="text-lg font-semibold tracking-tight">
            request health
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            measured endpoint traffic and issues across workspace environments.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {health.data?.refreshed_at ? (
            <span>
              refreshed <Freshness timestamp={health.data.refreshed_at} now={Date.now()} />
            </span>
          ) : null}
          {error ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                health.reload();
                analytics.reload();
              }}
            >
              <RefreshCw /> retry
            </Button>
          ) : null}
        </div>
      </div>
      <WatchtowerTotals rows={rows} healthReady={healthReady} />
      {loading ? (
        <div
          role="status"
          aria-label="Loading Watchtower"
          className="grid gap-4 lg:grid-cols-[0.8fr_1.2fr]"
        >
          <CardSkeleton className="h-80 w-full" announce={false} />
          <CardSkeleton className="h-80 w-full" announce={false} />
          <span className="sr-only">loading watchtower…</span>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[0.8fr_1.2fr]">
          <AttentionQueue rows={rows} onOpen={onOpen} healthReady={healthReady} />
          <ReliabilityField rows={rows} />
        </div>
      )}
    </section>
  );
}

function briefingHealth(rows: WatchtowerRow[], reportAppIds: ReadonlySet<string> | null) {
  const byApp = new Map<string, WatchtowerRow>();
  for (const row of rows) {
    if (!byApp.has(row.project.appId) || row.project.environment === 'production')
      byApp.set(row.project.appId, row);
  }
  const scoped = [...byApp.values()];
  const projectHealth = Object.fromEntries(
    scoped.map((row) => {
      const endpoints = row.health?.endpoints;
      const state = endpoints?.metrics?.health_state;
      const issue = isAttention(row);
      const label = endpointNotApplicable(row)
        ? 'not applicable'
        : issue
          ? attentionLabel(row)
          : !endpoints
            ? 'unknown'
            : endpoints.state !== 'connected'
              ? stateLabels[endpoints.state]
              : endpoints.metrics?.successes_at_edge
                ? 'public successes counted at edge'
                : state === 'healthy'
                  ? 'healthy'
                  : endpoints.metrics &&
                      endpoints.metrics.request_count >= INSUFFICIENT_DATA_MIN_REQUESTS
                    ? 'latency uncertain'
                    : 'low volume';
      return [
        row.project.appId,
        {
          label,
          tone: issue
            ? ('attention' as const)
            : label === 'healthy'
              ? ('healthy' as const)
              : ('muted' as const),
        },
      ];
    }),
  );
  return {
    projectHealth,
    attentionItems: scoped.filter(isAttention).map((row) => ({
      app_id: row.project.appId,
      name: row.project.name,
      label: attentionLabel(row),
      p95_ms: row.health?.endpoints.metrics?.p95_ms ?? null,
      error_rate: row.health?.endpoints.metrics?.successes_at_edge
        ? null
        : (row.health?.endpoints.metrics?.error_rate ?? null),
      report_scoped: reportAppIds?.has(row.project.appId),
    })),
    healthCoverage: reportAppIds
      ? {
          measured: [...reportAppIds].filter((appId) => {
            const row = byApp.get(appId);
            return Boolean(
              row &&
              !endpointNotApplicable(row) &&
              ['healthy', 'degraded', 'unhealthy'].includes(
                row.health?.endpoints.metrics?.health_state ?? '',
              ),
            );
          }).length,
          applicable: [...reportAppIds].filter((appId) => {
            const row = byApp.get(appId);
            return !row || !endpointNotApplicable(row);
          }).length,
          total: reportAppIds.size,
        }
      : undefined,
  };
}

function reportHealthScope(report: DailyEngagementReportV1 | null) {
  return report
    ? {
        appIds: new Set(report.products.map((product) => product.app_id)),
        serverRequestsApplicability: reportServerApplicability(report),
      }
    : null;
}

function preferredEnvironment(projects: ProjectsViewProject[], appId: string) {
  return (
    projects.find((item) => item.appId === appId && item.environment === 'production') ??
    projects.find((item) => item.appId === appId)
  );
}

export function ProjectsView({ projects, ownerToken, onOpen }: ProjectsViewProps): ReactElement {
  const analytics = useWorkspaceAnalytics(ownerToken);
  const health = useWorkspaceHealth(ownerToken);
  const [reportScope, setReportScope] = useState<ReturnType<typeof reportHealthScope>>(null);
  const onDailyReport = useCallback((report: DailyEngagementReportV1 | null) => {
    setReportScope(reportHealthScope(report));
  }, []);
  const rows = useMemo(
    () =>
      projects.map((project): WatchtowerRow => ({
        project,
        analytics: analytics.data?.projects.find(
          (item) => item.app_id === project.appId && item.environment_id === project.environmentId,
        ),
        health: health.data?.environments.find(
          (item) => item.app_id === project.appId && item.environment_id === project.environmentId,
        ),
        serverRequestsApplicability: reportScope?.serverRequestsApplicability.get(project.appId),
      })),
    [projects, analytics.data, health.data, reportScope],
  );
  const now = health.data?.refreshed_at ?? analytics.data?.live.measured_at ?? Date.now();

  const briefing = useMemo(
    () => briefingHealth(rows, reportScope?.appIds ?? null),
    [rows, reportScope],
  );
  if (!projects.length) return <EmptyProjectsView ownerToken={ownerToken} />;

  const error = health.error || analytics.error;
  const loading = !health.data && !health.error;
  return (
    <section
      aria-labelledby="daily-engagement-title"
      className="mx-auto w-full max-w-7xl space-y-6"
    >
      <CatalogSync ownerToken={ownerToken} />
      {error ? (
        <ErrorState
          title="some Watchtower data could not refresh"
          detail={error}
          onRetry={() => {
            health.reload();
            analytics.reload();
          }}
        />
      ) : null}
      <DailyEngagement
        ownerToken={ownerToken}
        projects={projects}
        onReport={onDailyReport}
        {...briefing}
        onOpenProduct={(appId, focus, source, date) => {
          const project = preferredEnvironment(projects, appId);
          if (project) onOpen(project, focus, source, date);
        }}
      />
      <OwnerAlertFeed ownerToken={ownerToken} />
      <MonitoringCoverage
        ownerToken={ownerToken}
        catalogManaged={projects.some((project) => project.catalog?.source === 'saas-maker')}
      />
      <details className="group rounded-xl border bg-card/40">
        <summary className="flex min-h-12 cursor-pointer items-center justify-between px-5 py-4 text-sm font-medium">
          request health and collection details
          <span className="text-xs font-normal text-muted-foreground">
            last 24 hours · expand to investigate
          </span>
        </summary>
        <div className="space-y-5 border-t p-4 sm:p-5">
          <RequestHealthSection
            rows={rows}
            health={health}
            analytics={analytics}
            loading={loading}
            error={error}
            onOpen={onOpen}
          />
          <Inventory
            rows={rows}
            now={now}
            onOpen={onOpen}
            healthReady={Boolean(health.data)}
            loading={loading}
          />
        </div>
      </details>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Activity className="size-3" /> requests are server or function calls, never a count of
        people. Missing data is shown as unknown.
      </p>
    </section>
  );
}
