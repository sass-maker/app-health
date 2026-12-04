import { CatalogSync, CATALOG_SYNC_EVENT, type CatalogSyncCommit } from './CatalogSync.js';
import { useCatalogRevision } from './useCatalogRevision.js';
import { PaymentConnections } from './PaymentConnections.js';
import { WorkspacePanel, PendingInvitation } from './WorkspacePanel.js';
import {
  useWorkspaceScope,
  workspaceScope,
  refreshWorkspace,
  selectWorkspace,
  workspaceCanManage,
} from './lib/workspace-scope.js';
import { DataTable, DataTableSkeleton, type DataColumn } from './components/ResourceTable.js';
import { FilterBar } from '@saas-maker/ui/blocks/filter-bar';
import { AnalyticsCacheProvider } from './AnalyticsCache.js';
import {
  DASHBOARD_PAGES,
  type DashboardView,
  type BackendView,
  capabilityView,
} from './dashboard-navigation.js';
import { LabeledSelect as IdentitySelect } from './LabeledSelect.js';
import { AnalyticsSharing } from './AnalyticsSharing.js';
import { NativeKeys } from './NativeKeys.js';
import { pollWhileVisible } from './lib/visible-poll.js';
import { apiUrl, ownerFetch } from './lib/owner-fetch.js';
import { useAccountBootstrap } from './lib/account-bootstrap.js';
import { SpeedView } from './SpeedView.js';
import { EnvironmentCreateForm } from './EnvironmentCreateForm.js';
import { ProductBrand, ProductShell } from './ProductShell.js';
import { AnalyticsView } from './AnalyticsView.js';
import { AgentSetupPrompt } from './AgentSetupPrompt.js';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock3,
  Database,
  EyeOff,
  Globe2,
  KeyRound,
  MousePointer2,
  Radio,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import {
  createElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ReactElement,
} from 'react';
import {
  DEGRADED_ERROR_RATE,
  DEGRADED_P95_MS,
  INSUFFICIENT_DATA_MIN_REQUESTS,
  LOG_LEVELS,
  LOG_SOURCES,
  LogQueryResponseV1 as LogQueryResponseV1Schema,
  SEED_APP_ID,
  SEED_APP_NAME,
  SEED_ENV_ID,
  SEED_ENV_NAME,
  UNHEALTHY_ERROR_RATE,
  UNHEALTHY_P95_MS,
  WINDOWS,
  CAPABILITY_IDS,
  EnvironmentCapabilities as EnvironmentCapabilitiesSchema,
  EnvironmentKeyResponse as EnvironmentKeyResponseSchema,
  EndpointQueryResponseV1 as EndpointQueryResponseV1Schema,
  InstallationStatusV1 as InstallationStatusV1Schema,
  type CapabilityId,
  type EnvironmentCapabilities,
  type EnvironmentKeyResponse,
  type CreateAppResponseV1,
  type EndpointAggregateV1,
  type EndpointQueryResponseV1,
  type FailureEventV1,
  type FailureQueryResponseV1,
  type InstallationStatusV1,
  type ListAppsResponseV1,
  type CreatePublicLogKeyResponseV1,
  type ListPublicLogKeysResponseV1,
  type LogLevel,
  type LogQueryResponseV1,
  type LogSource,
  type PublicLogKeyV1,
  type StoredLogV1,
  type Runtime,
  type Window,
} from '@app-health/contracts';
import { GoogleSignIn } from './GoogleSignIn.js';
import { GitHubIcon } from './GitHubIcon';
import { Badge } from '@saas-maker/ui/components/badge';
import { Button } from '@saas-maker/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@saas-maker/ui/components/card';
import { Input } from '@saas-maker/ui/components/input';
import { Skeleton } from '@saas-maker/ui/components/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@saas-maker/ui/components/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@saas-maker/ui/components/tabs';
import { Alert, AlertDescription, AlertTitle } from './components/ui/alert.js';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './components/ui/alert-dialog.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@saas-maker/ui/components/table';
import { ThemeToggle } from './ThemeToggle.js';
import { ProjectsView } from './ProjectsView.js';
import { OperationsView } from './OperationsView.js';

const INGEST_ORIGIN =
  (import.meta.env.VITE_APP_HEALTH_INGEST_ORIGIN as string | undefined) ?? window.location.origin;
const projectStorageKey = () =>
  `app-health-v0-project${workspaceScope().id ? ':' + workspaceScope().id : ''}`;

type SortKey = 'health' | 'requests' | 'error_rate' | 'p95' | 'size' | 'last_seen';
type SortDirection = 'asc' | 'desc';

const WINDOW_LABELS: Record<Window, string> = {
  '15m': '15 minutes',
  '1h': '1 hour',
  '24h': '24 hours',
};

interface SavedProject {
  catalog?: import('@app-health/contracts').CatalogMetadata;
  appId: string;
  environmentId: string;
  name: string;
  environment: string;
}

const healthWeight: Record<EndpointAggregateV1['health_state'], number> = {
  unhealthy: 4,
  degraded: 3,
  'insufficient-data': 2,
  healthy: 1,
};

function readDashboardResponse<T>(
  value: unknown,
  schema: { safeParse: (value: unknown) => { success: boolean; data?: T } },
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid ${label} response`);
  return parsed.data as T;
}

/** Fetch an owner API URL and parse JSON, throwing on non-2xx so callers share one error path. */
async function loadOwnerJson(url: URL, ownerToken: string, signal?: AbortSignal): Promise<unknown> {
  const response = await ownerFetch(url, ownerToken, { signal });
  if (!response.ok) throw new Error(`API returned ${response.status}`);
  return response.json();
}

function readCapabilities(value: unknown): EnvironmentCapabilities {
  const parsed = EnvironmentCapabilitiesSchema.safeParse(value);
  if (
    !parsed.success ||
    !CAPABILITY_IDS.every((id) => parsed.data.capabilities.some((item) => item.id === id))
  )
    throw new Error('capability status is incomplete');
  return parsed.data;
}

function useEnvironmentCapabilities(project: SavedProject, ownerToken: string) {
  const [data, setData] = useState<EnvironmentCapabilities | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    setData(null);
  }, [ownerToken, project]);

  useEffect(() => {
    let cancelled = false;
    setError('');
    setLoading(true);
    async function load(): Promise<void> {
      try {
        const url = scopedUrl('/v1/capabilities', project);
        const next = readCapabilities(await loadOwnerJson(url, ownerToken));
        if (!cancelled) {
          setData(next);
          setError('');
        }
      } catch (cause) {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : 'capability status is unavailable');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    const stopPolling = pollWhileVisible(() => void load(), 10_000);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [ownerToken, project, refresh]);

  async function save(enabled: CapabilityId[]): Promise<boolean> {
    setSaving(true);
    setError('');
    try {
      const url = scopedUrl('/v1/capabilities', project);
      const response = await ownerFetch(url, ownerToken, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!response.ok) throw new Error(`API returned ${response.status}`);
      setData(readCapabilities(await response.json()));
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'could not save capabilities');
      return false;
    } finally {
      setSaving(false);
    }
  }

  return {
    data,
    error,
    loading,
    saving,
    reload: () => setRefresh((value) => value + 1),
    save,
  };
}

function readProject(): SavedProject | null {
  try {
    const raw = localStorage.getItem(projectStorageKey());
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<SavedProject>;
    if (!value.appId || !value.environmentId || !value.name || !value.environment) return null;
    return value as SavedProject;
  } catch {
    return null;
  }
}

function availableProjects(listed: ListAppsResponseV1): SavedProject[] {
  return listed.apps.flatMap((entry) =>
    entry.environments.map((environment) => ({
      appId: entry.app.id,
      environmentId: environment.id,
      name: entry.app.name,
      catalog: entry.catalog,
      environment: environment.name,
    })),
  );
}

function shouldKeepSetupView(
  project: SavedProject | null,
  strict: boolean,
  completingCatalogRead: boolean | undefined,
) {
  return !strict && !project && !completingCatalogRead;
}

function inventoryReadCurrent(cancelled: boolean, epoch: number) {
  return !cancelled && epoch === workspaceScope().epoch;
}

function selectionNeedsRefresh(current: SavedProject | null, selected: SavedProject) {
  return (
    !current ||
    selected.appId !== current.appId ||
    selected.environmentId !== current.environmentId ||
    selected.name !== current.name
  );
}

function authorizedProject(
  current: SavedProject | null,
  available: SavedProject[],
): SavedProject | null {
  if (!current) return available[0] ?? null;
  return (
    available.find(
      (candidate) =>
        candidate.appId === current.appId && candidate.environmentId === current.environmentId,
    ) ??
    available[0] ??
    null
  );
}

function requestedProjectFromLocation(): { appId: string; environmentId: string } | null {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('project') && !params.has('environment')) return null;
  return {
    appId: params.get('project')?.trim() ?? '',
    environmentId: params.get('environment')?.trim() ?? '',
  };
}

function projectUnavailableMessage(target: { appId: string; environmentId: string }): string {
  if (!target.appId || !target.environmentId)
    return 'this analytics link is incomplete. choose a project from your workspace.';
  return 'this project is unavailable in the signed-in workspace. choose a project from your workspace.';
}

function resolveInventorySelection(
  project: SavedProject | null,
  requestedProject: { appId: string; environmentId: string } | null,
  strictRequestedProject: boolean,
  available: SavedProject[],
): { selected: SavedProject | null; unavailableTarget: boolean } {
  if (!strictRequestedProject || !requestedProject)
    return { selected: authorizedProject(project, available), unavailableTarget: false };
  const selected =
    available.find(
      (candidate) =>
        candidate.appId === requestedProject.appId &&
        candidate.environmentId === requestedProject.environmentId,
    ) ?? null;
  return { selected, unavailableTarget: selected === null };
}

function sortValue(endpoint: EndpointAggregateV1, key: SortKey): number {
  if (key === 'health') return healthWeight[endpoint.health_state];
  if (key === 'requests') return endpoint.request_count;
  if (key === 'p95') return endpoint.p95_ms;
  if (key === 'size') return endpoint.avg_response_bytes ?? -1;
  if (key === 'error_rate')
    return endpoint.successes_at_edge ? endpoint.error_count : endpoint.error_rate;
  return endpoint.last_seen ?? 0;
}

export function sortEndpoints(
  endpoints: EndpointAggregateV1[],
  key: SortKey,
  direction: SortDirection,
): EndpointAggregateV1[] {
  const factor = direction === 'desc' ? -1 : 1;
  return endpoints
    .map((endpoint, index) => ({ endpoint, index }))
    .sort((a, b) => {
      if (
        key === 'error_rate' &&
        Boolean(a.endpoint.successes_at_edge) !== Boolean(b.endpoint.successes_at_edge)
      )
        return a.endpoint.successes_at_edge ? 1 : -1;
      if (key !== 'last_seen' && a.endpoint.metrics_available !== b.endpoint.metrics_available) {
        return a.endpoint.metrics_available === false ? 1 : -1;
      }
      const av = sortValue(a.endpoint, key);
      const bv = sortValue(b.endpoint, key);
      return av === bv ? a.index - b.index : (av - bv) * factor;
    })
    .map(({ endpoint }) => endpoint);
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KiB`;
  const mib = kib / 1024;
  return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MiB`;
}

function formatPercentileUpperBound(milliseconds: number): string {
  return `≤ ${milliseconds.toLocaleString()} ms`;
}

function formatAge(timestamp: number | null): string {
  if (timestamp === null) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

function methodClass(method: string): string {
  if (method === 'GET')
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400';
  if (method === 'POST')
    return 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400';
  if (method === 'DELETE') return 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400';
  return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400';
}

function healthClass(state: EndpointAggregateV1['health_state']): string {
  if (state === 'healthy')
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400';
  if (state === 'degraded')
    return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400';
  if (state === 'unhealthy') return 'border-destructive/30 bg-destructive/10 text-destructive';
  return 'border-border bg-muted text-muted-foreground';
}

export function OwnerUnlock({
  onUnlock,
  googleEnabled = false,
}: {
  onUnlock: (token: string, listed: ListAppsResponseV1) => void;
  googleEnabled?: boolean;
}): ReactElement {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const response = await ownerFetch('/v1/apps', token.trim());
      if (response.status === 403) throw new Error('that owner key was not accepted');
      if (!response.ok) throw new Error(`App Health returned ${response.status}`);
      onUnlock(token.trim(), (await response.json()) as ListAppsResponseV1);
      setToken('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'could not unlock App Health');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b">
        <div className="mx-auto flex h-16 max-w-6xl items-center px-4 sm:px-6">
          <ProductBrand />
          <div className="ml-auto">
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main className="mx-auto grid max-w-6xl gap-12 px-4 py-14 sm:px-6 sm:py-20 lg:grid-cols-[1.12fr_0.88fr] lg:items-center lg:py-28">
        <section aria-labelledby="unlock-title">
          <Badge variant="secondary" className="gap-2 font-medium">
            <Radio className="size-3.5" /> private product workspace
          </Badge>
          <h1
            id="unlock-title"
            className="mt-6 max-w-3xl text-balance text-5xl font-semibold leading-[1.02] tracking-[-0.05em] sm:text-6xl"
          >
            understand what people do—and what gets in their way.
          </h1>
          <p className="mt-6 max-w-2xl text-base leading-7 text-muted-foreground sm:text-lg">
            Bring web traffic and intentional product events into one workspace, with application
            health nearby when the experience needs investigation.
          </p>
          <div className="mt-9 grid gap-3 sm:grid-cols-3" aria-label="Product capabilities">
            {[
              {
                Icon: BarChart3,
                label: 'web analytics',
                copy: 'page views, sources, and live sessions.',
              },
              {
                Icon: MousePointer2,
                label: 'named events',
                copy: 'the product actions your team chooses to measure.',
              },
              {
                Icon: Activity,
                label: 'app health',
                copy: 'route traffic, errors, latency, and logs.',
              },
            ].map(({ Icon, label, copy }) => (
              <Card key={label} className="bg-card/60 shadow-none">
                <CardContent className="p-4">
                  <Icon className="size-4 text-primary" />
                  <strong className="mt-4 block text-sm">{label}</strong>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">{copy}</p>
                </CardContent>
              </Card>
            ))}
          </div>
          <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
            <Badge variant="outline" className="font-normal">
              connect your first project
            </Badge>
            <a className="hover:text-foreground" href="/changelog">
              see what is shipped
            </a>
            <a
              className="inline-flex items-center gap-2 hover:text-foreground"
              href="https://github.com/sass-maker/app-health"
              aria-label="GitHub repository"
            >
              <GitHubIcon /> source
            </a>
          </div>
        </section>
        <Card aria-label="Unlock App Health" className="border-border/80 shadow-xl">
          <CardHeader>
            <CardTitle className="text-2xl">open your workspace</CardTitle>
            <p className="text-sm leading-6 text-muted-foreground">
              {googleEnabled
                ? 'sign in to see your products and their analytics.'
                : 'enter the owner key for this private deployment.'}
            </p>
          </CardHeader>
          <CardContent className="space-y-5">
            {googleEnabled ? <GoogleSignIn /> : null}
            {googleEnabled ? (
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" /> existing deployment key
                <span className="h-px flex-1 bg-border" />
              </div>
            ) : null}
            <form className="space-y-4" onSubmit={(event) => void submit(event)}>
              <label className="grid gap-2 text-sm font-medium">
                owner key
                <Input
                  autoComplete="current-password"
                  autoFocus={!googleEnabled}
                  maxLength={256}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder="aho_••••••••••••"
                  required
                  spellCheck={false}
                  type="password"
                  value={token}
                />
              </label>
              {error ? (
                <Alert variant="destructive">
                  <AlertTriangle />
                  <AlertTitle>could not open the workspace</AlertTitle>
                  <AlertDescription>{error}. check the key and try again.</AlertDescription>
                </Alert>
              ) : null}
              <Button className="h-11 w-full" disabled={submitting || !token.trim()} type="submit">
                {submitting ? 'checking…' : 'unlock'}
              </Button>
            </form>
            <p className="text-xs leading-5 text-muted-foreground">
              Your key stays in memory and clears when this page closes.
            </p>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}

function Setup({
  ownerToken,
  onCreated,
}: {
  ownerToken: string;
  onCreated: (created: CreateAppResponseV1) => void;
}): ReactElement {
  const [name, setName] = useState('');
  const [environment, setEnvironment] = useState('production');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const response = await ownerFetch('/v1/apps', ownerToken, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, environment, key_scope: 'environment' }),
      });
      if (!response.ok) throw new Error(`Setup API returned ${response.status}`);
      onCreated((await response.json()) as CreateAppResponseV1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'could not create the app');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto grid max-w-6xl gap-8 px-4 py-8 sm:px-6 sm:py-14 lg:grid-cols-[1.1fr_0.9fr] lg:items-center lg:gap-12 lg:py-28">
      <section aria-labelledby="setup-title" className="order-2 lg:order-1">
        <Badge variant="secondary" className="gap-2 font-medium">
          <BarChart3 className="size-3.5" /> add your product
        </Badge>
        <h1
          id="setup-title"
          className="mt-6 max-w-2xl text-balance text-5xl font-semibold leading-[1.02] tracking-[-0.05em] sm:text-6xl"
        >
          start with a product you want to understand.
        </h1>
        <p className="mt-6 max-w-xl text-base leading-7 text-muted-foreground sm:text-lg">
          Create a project, add the browser tracker, and start with page views and the product
          actions your team cares about. Application health stays close when you need context.
        </p>
        <div className="mt-8 hidden gap-3 text-sm text-muted-foreground sm:grid sm:grid-cols-2">
          <span className="flex items-center gap-2 rounded-md border bg-card/60 p-3">
            <BarChart3 className="size-4 text-primary" /> page views and sources
          </span>
          <span className="flex items-center gap-2 rounded-md border bg-card/60 p-3">
            <MousePointer2 className="size-4 text-primary" /> named product events
          </span>
          <span className="flex items-center gap-2 rounded-md border bg-card/60 p-3">
            <Radio className="size-4 text-primary" /> live sessions
          </span>
          <span className="flex items-center gap-2 rounded-md border bg-card/60 p-3">
            <Activity className="size-4 text-primary" /> route and log context
          </span>
        </div>
      </section>
      <Card aria-label="Create an App Health project" className="order-1 shadow-xl lg:order-2">
        <CardHeader>
          <p className="text-xs font-semibold  tracking-[0.16em] text-primary">
            Step 1 · Add a product
          </p>
          <CardTitle className="text-2xl">create your project</CardTitle>
          <p className="text-sm leading-6 text-muted-foreground">
            Use the name your team knows. You can connect browser analytics after creation.
          </p>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={(event) => void submit(event)}>
            <label className="grid gap-2 text-sm font-medium">
              application name
              <Input
                required
                maxLength={128}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="customer-portal"
                autoFocus
              />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              environment
              <Input
                required
                maxLength={64}
                value={environment}
                onChange={(event) => setEnvironment(event.target.value)}
              />
            </label>
            {error ? (
              <Alert variant="destructive">
                <AlertTriangle />
                <AlertTitle>setup failed</AlertTitle>
                <AlertDescription>{error}. check the local API and try again.</AlertDescription>
              </Alert>
            ) : null}
            <Button className="h-11 w-full" disabled={submitting || !name.trim()} type="submit">
              {submitting ? 'creating…' : 'create project'}
            </Button>
          </form>
          <p className="mt-4 text-xs leading-5 text-muted-foreground">
            {import.meta.env.DEV
              ? 'local preview · no cloud resources are created.'
              : 'project keys are shown once. save yours before continuing.'}
          </p>
        </CardContent>
      </Card>
    </main>
  );
}

function KeySetup({
  created,
  onDone,
}: {
  created: CreateAppResponseV1;
  onDone: () => void;
}): ReactElement {
  type SetupRuntime = 'express' | 'hono' | 'pages' | 'echo' | 'otel';
  const [runtime, setRuntime] = useState<SetupRuntime>('express');
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<'key' | 'snippet' | null>(null);
  const key = created.key.key;
  const expressSnippet = `npm install https://github.com/sass-maker/app-health/releases/download/node-v0.4.0/saas-maker-app-health-0.4.0.tgz\n\nimport { createAppHealthClient } from '@saas-maker/app-health';\nimport { expressMiddleware } from '@saas-maker/app-health/express';\n\nconst appHealth = createAppHealthClient({\n  key: '${key}',\n  environment: ${JSON.stringify(created.environment.name)},\n  endpoint: '${INGEST_ORIGIN}/v1/ingest',\n});\n\napp.use(expressMiddleware({ client: appHealth }));`;
  const honoSnippet = `npm install https://github.com/sass-maker/app-health/releases/download/node-v0.4.0/saas-maker-app-health-0.4.0.tgz\n\nimport { createAppHealthClient } from '@saas-maker/app-health';\nimport { honoMiddleware } from '@saas-maker/app-health/hono';\n\nconst appHealth = createAppHealthClient({\n  key: '${key}',\n  environment: ${JSON.stringify(created.environment.name)},\n  endpoint: '${INGEST_ORIGIN}/v1/ingest',\n  runtime: 'worker',\n  disableTimer: true,\n});\n\napp.use('*', honoMiddleware({ client: appHealth }));`;
  const pagesSnippet = `npm install https://github.com/sass-maker/app-health/releases/download/node-v0.4.0/saas-maker-app-health-0.4.0.tgz\n\nimport { createAppHealthClient } from '@saas-maker/app-health';\nimport { withPagesFunctionHealth } from '@saas-maker/app-health/pages';\n\nconst appHealth = createAppHealthClient({\n  key: '${key}',\n  environment: ${JSON.stringify(created.environment.name)},\n  endpoint: '${INGEST_ORIGIN}/v1/ingest',\n  runtime: 'worker',\n  disableTimer: true,\n});\n\nexport const onRequestGet = withPagesFunctionHealth(\n  { client: appHealth, route: '/users/:id' },\n  async () => Response.json({ ok: true }),\n);`;
  const echoSnippet = `go get github.com/sarthakagrawal927/app-health/packages/go/echo/v5@v5.1.0\n\nimport apphealthechov5 "github.com/sarthakagrawal927/app-health/packages/go/echo/v5"\n\ncleanup := apphealthechov5.Install(e, apphealthechov5.Config{\n  Enabled: true,\n  Environment: ${JSON.stringify(created.environment.name)},\n  Key: ${JSON.stringify(key)},\n  Project: ${JSON.stringify(created.app.name)},\n})\ndefer cleanup()`;
  const otelSnippet = `processors:\n  resource/app_health:\n    attributes:\n      - key: deployment.environment.name\n        value: ${JSON.stringify(created.environment.name)}\n        action: upsert\n\nexporters:\n  otlphttp/app_health:\n    traces_endpoint: '${INGEST_ORIGIN}/v1/traces'\n    headers:\n      Authorization: 'Bearer ${key}'\n\nservice:\n  pipelines:\n    traces:\n      # Keep your current receivers and processors.\n      processors: [your_existing_processors, resource/app_health]\n      exporters: [your_existing_exporter, otlphttp/app_health]`;
  const snippets: Record<SetupRuntime, string> = {
    express: expressSnippet,
    hono: honoSnippet,
    pages: pagesSnippet,
    echo: echoSnippet,
    otel: otelSnippet,
  };

  async function copy(value: string, label: 'key' | 'snippet'): Promise<void> {
    setCopyError(null);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard API unavailable');
      await navigator.clipboard.writeText(value);
      setCopied(label);
    } catch {
      setCopied(null);
      setCopyError(label);
    }
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b">
        <div className="mx-auto flex h-16 max-w-5xl items-center px-4 sm:px-6">
          <ProductBrand />
          <div className="ml-auto">
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-5xl space-y-6 px-4 py-10 sm:px-6 sm:py-14">
        <div className="flex items-start gap-4">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="size-5" />
          </span>
          <div>
            <Badge variant="secondary">project ready</Badge>
            <h1 className="mt-3 text-3xl font-semibold tracking-tight">
              save the application health key
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
              This server key is shown once. Save it if you want route and latency context; browser
              analytics setup comes next.
            </p>
          </div>
        </div>
        <Card className="shadow-none">
          <CardContent className="space-y-4 p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-muted-foreground">Ingest key</p>
                <code className="mt-2 block break-all rounded-md bg-muted p-3 text-xs">{key}</code>
              </div>
              <Button variant="outline" onClick={() => void copy(key, 'key')}>
                {copied === 'key' ? 'copied' : 'copy key'}
              </Button>
            </div>
            {copyError === 'key' ? <CopyFallback subject="key" /> : null}
          </CardContent>
        </Card>
        <div className="flex justify-end">
          <Button size="lg" onClick={onDone}>
            save key and choose capabilities
          </Button>
        </div>
        <Card className="overflow-hidden shadow-none">
          <Tabs value={runtime} onValueChange={(value) => setRuntime(value as typeof runtime)}>
            <CardHeader className="border-b">
              <CardTitle className="text-base">optional application health setup</CardTitle>
              <p className="text-sm text-muted-foreground">
                Choose the runtime behind this product to add route, latency, and error context.
              </p>
              <TabsList
                aria-label="Ingestion source"
                className="mt-3 h-auto flex-wrap justify-start"
              >
                <TabsTrigger value="express" onClick={() => setRuntime('express')}>
                  Express
                </TabsTrigger>
                <TabsTrigger value="hono" onClick={() => setRuntime('hono')}>
                  Hono worker
                </TabsTrigger>
                <TabsTrigger value="pages" onClick={() => setRuntime('pages')}>
                  Pages Functions
                </TabsTrigger>
                <TabsTrigger value="echo" onClick={() => setRuntime('echo')}>
                  Go + Echo
                </TabsTrigger>
                <TabsTrigger value="otel" onClick={() => setRuntime('otel')}>
                  existing OpenTelemetry
                </TabsTrigger>
              </TabsList>
            </CardHeader>
            <CardContent className="pt-5">
              {(Object.entries(snippets) as [SetupRuntime, string][]).map(
                ([value, currentSnippet]) => (
                  <TabsContent key={value} value={value} className="mt-0 space-y-4">
                    <pre className="max-h-[32rem] overflow-auto rounded-lg bg-zinc-950 p-4 text-xs leading-6 text-zinc-100">
                      <code>{currentSnippet}</code>
                    </pre>
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <p className="text-xs text-muted-foreground">
                        {value === 'otel'
                          ? 'reload your collector and send one traced request to a server route.'
                          : 'run your application and make one request to any route.'}
                      </p>
                      <Button
                        variant="outline"
                        onClick={() => void copy(currentSnippet, 'snippet')}
                      >
                        {copied === 'snippet' ? 'copied snippet' : 'copy snippet'}
                      </Button>
                    </div>
                    {copyError === 'snippet' ? <CopyFallback subject="snippet" /> : null}
                  </TabsContent>
                ),
              )}
            </CardContent>
          </Tabs>
        </Card>
      </main>
    </div>
  );
}

function CopyFallback({ subject }: { subject: 'key' | 'snippet' }): ReactElement {
  return (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>automatic copy unavailable</AlertTitle>
      <AlertDescription>
        select the {subject} above and copy it manually. the value remains visible on this page.
      </AlertDescription>
    </Alert>
  );
}

function connectedTitle(runtime: Runtime | undefined): string {
  if (runtime === 'otel') return 'OpenTelemetry connected';
  if (runtime === 'worker') return 'Cloudflare Worker connected';
  return 'SDK connected';
}

function connectedRuntimeLabel(runtime: Runtime | undefined): string {
  if (runtime === 'node') return 'Node.js';
  if (runtime === 'worker') return 'Cloudflare Worker';
  if (runtime === 'go') return 'Go';
  return 'your OpenTelemetry pipeline';
}

function connectedMessage(runtime: Runtime | undefined): string {
  return runtime
    ? `${connectedRuntimeLabel(runtime)} is sending endpoint summaries.`
    : 'endpoint summaries are arriving.';
}

function statusBannerCopy(status: InstallationStatusV1): [string, string] {
  if (status.state === 'waiting')
    return [
      'waiting for traffic',
      'start your service and make one request. this page checks automatically.',
    ];
  if (status.state === 'connected')
    return [connectedTitle(status.runtime), connectedMessage(status.runtime)];
  if (status.state === 'stale')
    return [
      'traffic has gone quiet',
      'this source connected before, but no recent events arrived. check that your service is running.',
    ];
  if (status.state === 'revoked')
    return [
      'ingest key revoked',
      'create a fresh project key before this service can send more endpoint summaries.',
    ];
  return [
    'installation check unavailable',
    'the metrics API could not verify this installation. your application remains unaffected.',
  ];
}

function StatusBanner({
  status,
  fixture,
}: {
  status: InstallationStatusV1;
  fixture: boolean;
}): ReactElement {
  const [title, message] = fixture
    ? [
        'sample data',
        'these metrics are seeded fixtures, not traffic received from an SDK. create a project to verify your own service.',
      ]
    : statusBannerCopy(status);
  const stateClass =
    status.state === 'connected'
      ? 'border-emerald-500/25 bg-emerald-500/5'
      : status.state === 'waiting'
        ? 'border-primary/25 bg-primary/5'
        : 'border-amber-500/25 bg-amber-500/5';
  const Icon = status.state === 'connected' ? CheckCircle2 : Clock3;
  return (
    <Alert aria-live="polite" className={stateClass}>
      <Icon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="sm:flex-row sm:items-center sm:justify-between">
        <p>{message}</p>
        {status.state === 'waiting' ? (
          <Badge variant="outline" className="w-fit font-normal">
            checking every 10s
          </Badge>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function endpointErrorSummary(endpoint: EndpointAggregateV1): string {
  if (endpoint.metrics_available === false) return '—';
  return endpoint.successes_at_edge
    ? `${endpoint.error_count.toLocaleString()} captured 5xx`
    : `${(endpoint.error_rate * 100).toFixed(1)}%`;
}

function EndpointCell({
  endpoint,
  column,
}: {
  endpoint: EndpointAggregateV1;
  column: number;
}): ReactElement {
  const hasMetrics = endpoint.metrics_available !== false;
  const sampled = endpoint.upstream_sampled || endpoint.sampled;
  const cells = [
    <span key="0">
      <Badge variant="outline" className={methodClass(endpoint.method)}>
        {endpoint.method}
      </Badge>
    </span>,
    <span key="1">
      <div className="grid gap-1">
        <code className="text-xs font-medium">{endpoint.route}</code>
        {sampled ? (
          <span className="text-xs text-muted-foreground">
            {endpoint.upstream_sampled ? 'OTel sampled estimate' : 'sampled estimate'}
          </span>
        ) : null}
      </div>
    </span>,
    <span key="2" className="tabular-nums">
      {hasMetrics
        ? endpoint.request_count.toLocaleString() + (endpoint.successes_at_edge ? ' captured' : '')
        : '—'}
    </span>,
    <span
      key="3"
      className={`tabular-nums ${hasMetrics && !endpoint.successes_at_edge && endpoint.error_rate >= 0.01 ? 'text-destructive' : ''}`}
    >
      {endpointErrorSummary(endpoint)}
    </span>,
    <span key="4" className="tabular-nums" title="histogram upper-bound estimate">
      {hasMetrics ? formatPercentileUpperBound(endpoint.p50_ms) : '—'}
    </span>,
    <span key="5" className="tabular-nums" title="histogram upper-bound estimate">
      {hasMetrics ? formatPercentileUpperBound(endpoint.p95_ms) : '—'}
    </span>,
    <span key="6" className="tabular-nums">
      {hasMetrics ? (
        <span className="inline-flex items-center gap-1.5">
          {formatBytes(endpoint.avg_response_bytes)}
          {endpoint.response_bytes_delta_pct !== null &&
          endpoint.response_bytes_delta_pct !== undefined ? (
            <span
              className={`text-xs ${endpoint.response_bytes_delta_pct > 5 ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}
              title="average payload size vs the previous window"
            >
              {endpoint.response_bytes_delta_pct > 0 ? '+' : ''}
              {endpoint.response_bytes_delta_pct.toFixed(0)}%
            </span>
          ) : null}
        </span>
      ) : (
        '—'
      )}
    </span>,
    <span key="7" className="text-muted-foreground">
      {formatAge(endpoint.last_seen)}
    </span>,
    <span key="8">
      <Badge variant="outline" className={healthClass(endpoint.health_state)}>
        {endpoint.successes_at_edge
          ? 'successes counted at edge'
          : hasMetrics
            ? endpoint.health_state.replace('-', ' ')
            : 'metrics unavailable'}
      </Badge>
    </span>,
  ];
  return cells[column]!;
}

const endpointColumns: DataColumn<EndpointAggregateV1>[] = [
  {
    id: 'method',
    header: 'method',
    value: (endpoint) => endpoint.method,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={0} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'route',
    header: 'route',
    value: (endpoint) => endpoint.route,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={1} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'requests',
    header: 'requests',
    value: (endpoint) => endpoint.request_count,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={2} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'error_rate',
    header: 'error rate',
    value: (endpoint) => endpoint.error_rate,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={3} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'p50',
    header: 'p50',
    value: (endpoint) => endpoint.p50_ms,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={4} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'p95',
    header: 'p95',
    value: (endpoint) => endpoint.p95_ms,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={5} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'size',
    header: 'avg size',
    value: (endpoint) => endpoint.avg_response_bytes,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={6} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'last_seen',
    header: 'last seen',
    value: (endpoint) => endpoint.last_seen,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={7} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'health',
    header: 'health',
    value: (endpoint) => endpoint.health_state,
    cell: (endpoint) => <EndpointCell endpoint={endpoint} column={8} />,
    sortable: false,
    hideable: false,
  },
];

function EndpointCard({ endpoint }: { endpoint: EndpointAggregateV1 }): ReactElement {
  const hasMetrics = endpoint.metrics_available !== false;
  const sampled = endpoint.upstream_sampled || endpoint.sampled;
  return (
    <Card className="shadow-none">
      <CardHeader
        className={`flex flex-row items-start justify-between gap-3 border-b pb-4 ${endpoint.successes_at_edge ? 'flex-wrap' : ''}`}
      >
        <div>
          <Badge variant="outline" className={methodClass(endpoint.method)}>
            {endpoint.method}
          </Badge>
          <div className="mt-2 grid gap-1">
            <code className="break-all text-xs font-medium">{endpoint.route}</code>
            {sampled ? (
              <span className="text-xs text-muted-foreground">
                {endpoint.upstream_sampled ? 'OTel sampled estimate' : 'sampled estimate'}
              </span>
            ) : null}
          </div>
        </div>
        <Badge variant="outline" className={healthClass(endpoint.health_state)}>
          {endpoint.successes_at_edge
            ? 'successes counted at edge'
            : hasMetrics
              ? endpoint.health_state.replace('-', ' ')
              : 'metrics unavailable'}
        </Badge>
      </CardHeader>
      <CardContent className="pt-4">
        <dl className="grid grid-cols-2 gap-4">
          {[
            [
              endpoint.successes_at_edge ? 'captured requests' : 'requests',
              hasMetrics ? endpoint.request_count.toLocaleString() : '—',
            ],
            [
              endpoint.successes_at_edge ? 'server errors' : 'error rate',
              endpointErrorSummary(endpoint),
            ],
            ['p50 upper bound', hasMetrics ? formatPercentileUpperBound(endpoint.p50_ms) : '—'],
            ['p95 upper bound', hasMetrics ? formatPercentileUpperBound(endpoint.p95_ms) : '—'],
            ['avg size', hasMetrics ? formatBytes(endpoint.avg_response_bytes) : '—'],
            [
              'size growth',
              hasMetrics && endpoint.response_bytes_delta_pct != null
                ? `${endpoint.response_bytes_delta_pct > 0 ? '+' : ''}${endpoint.response_bytes_delta_pct.toFixed(0)}% vs prev window`
                : '—',
            ],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-sm font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 border-t pt-3 text-xs text-muted-foreground">
          Last seen {formatAge(endpoint.last_seen)}
        </p>
      </CardContent>
    </Card>
  );
}

function TimeWindowControl({
  value,
  onChange,
}: {
  value: Window;
  onChange: (value: Window) => void;
}) {
  return (
    <div
      className="inline-flex rounded-lg border bg-card p-1"
      role="group"
      aria-label="Time window"
    >
      <FilterBar>
        {WINDOWS.map((window) => (
          <Button
            key={window}
            size="sm"
            variant={value === window ? 'secondary' : 'ghost'}
            aria-pressed={value === window}
            onClick={() => onChange(window)}
          >
            {window}
          </Button>
        ))}
      </FilterBar>
    </div>
  );
}

function EndpointHealth(props: {
  project: SavedProject;
  status: InstallationStatusV1 | null;
  error: string | null;
  loading: boolean;
  hasData: boolean;
  endpoints: EndpointAggregateV1[];
  sortKey: SortKey;
  sortDirection: SortDirection;
  onSort: (key: SortKey) => void;
}): ReactElement {
  const { project, status, error, loading, hasData, endpoints, sortKey, sortDirection, onSort } =
    props;
  const endpointSummary = !hasData
    ? loading
      ? 'loading endpoint count…'
      : 'endpoint count unavailable'
    : error
      ? `${endpoints.length} observed · showing last successful result`
      : loading
        ? `${endpoints.length} observed · refreshing`
        : `${endpoints.length} observed`;
  const columns = [
    ['requests', 'requests'],
    ['error_rate', 'error rate'],
    ['p95', 'p50'],
    ['p95', 'p95'],
    ['size', 'avg size'],
    ['last_seen', 'last seen'],
    ['health', 'health'],
  ] as [SortKey, string][];
  return (
    <div className="space-y-5">
      {error ? (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>can’t refresh endpoint data</AlertTitle>
          <AlertDescription className="sm:flex-row sm:items-center sm:justify-between">
            <p>{error}. your application is unaffected; the SDK fails open.</p>
            <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
              try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="min-h-32 sm:min-h-24">
        {status ? (
          <StatusBanner
            status={status}
            fixture={import.meta.env.DEV && project.appId === SEED_APP_ID}
          />
        ) : loading ? (
          <Skeleton className="h-32 w-full sm:h-24" />
        ) : null}
      </div>
      <Card className="overflow-hidden shadow-none" aria-busy={loading}>
        <CardHeader className="flex flex-row items-end justify-between gap-4 border-b">
          <div>
            <CardTitle className="text-base">observed endpoints</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground" role="status">
              {endpointSummary}
              {hasData ? ' · measurements update after each complete minute' : null}
            </p>
          </div>
          <FilterBar className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            <span>sort by</span>
            <Select value={sortKey} onValueChange={(value) => onSort(value as SortKey)}>
              <SelectTrigger aria-label="Sort endpoints" className="w-40 bg-background">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="health">health</SelectItem>
                <SelectItem value="requests">requests</SelectItem>
                <SelectItem value="error_rate">error rate</SelectItem>
                <SelectItem value="p95">p95 latency</SelectItem>
                <SelectItem value="last_seen">last seen</SelectItem>
              </SelectContent>
            </Select>
          </FilterBar>
        </CardHeader>
        <CardContent className="min-h-[28rem] p-0 lg:min-h-72">
          {loading && endpoints.length === 0 ? (
            <div aria-label="Loading endpoints">
              <DataTableSkeleton columns={endpointColumns} rows={3} />
            </div>
          ) : null}
          {!loading && !error && endpoints.length === 0 ? (
            <Alert className="m-4 w-auto">
              <Activity />
              <AlertTitle>no endpoints observed yet</AlertTitle>
              <AlertDescription>
                <p>
                  start {project.name}, then make a request to any route. measurements appear after
                  the minute completes.
                </p>
                <code className="mt-3 inline-block rounded-md bg-muted px-3 py-2 text-xs text-foreground">
                  curl http://localhost:3000/health
                </code>
              </AlertDescription>
            </Alert>
          ) : null}
          {endpoints.length > 0 ? (
            <>
              <div className="hidden xl:block">
                <DataTable
                  label="observed endpoints"
                  data={endpoints}
                  columns={endpointColumns}
                  getRowId={(endpoint) => `${endpoint.method}|${endpoint.route}`}
                  pageSize={Math.max(1, endpoints.length)}
                  manual={{ rowCount: endpoints.length, page: 0, onPageChange: () => {} }}
                  maxHeight="none"
                  toolbar={() => (
                    <FilterBar>
                      {columns.map(([key, label]) => (
                        <Button
                          key={`${key}-${label}`}
                          variant="ghost"
                          size="sm"
                          onClick={() => onSort(key)}
                        >
                          {label}
                          {sortKey === key ? (
                            <span
                              aria-label={sortDirection === 'desc' ? 'descending' : 'ascending'}
                            >
                              {sortDirection === 'desc' ? '↓' : '↑'}
                            </span>
                          ) : null}
                        </Button>
                      ))}
                    </FilterBar>
                  )}
                />
              </div>
              <div className="grid gap-3 p-4 lg:grid-cols-2 xl:hidden">
                {endpoints.map((endpoint) => (
                  <EndpointCard key={`${endpoint.method}|${endpoint.route}`} endpoint={endpoint} />
                ))}
              </div>
            </>
          ) : null}
        </CardContent>
      </Card>
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-sm">how health is decided</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 text-xs text-muted-foreground sm:grid-cols-2 xl:grid-cols-4">
          <p>
            <strong className="text-emerald-700 dark:text-emerald-400">Healthy</strong>
            <br />
            under {DEGRADED_ERROR_RATE * 100}% errors and {DEGRADED_P95_MS / 1000}s p95
          </p>
          <p>
            <strong className="text-amber-700 dark:text-amber-400">Degraded</strong>
            <br />
            at least {DEGRADED_ERROR_RATE * 100}% errors or {DEGRADED_P95_MS / 1000}s p95
          </p>
          <p>
            <strong className="text-destructive">Unhealthy</strong>
            <br />
            at least {UNHEALTHY_ERROR_RATE * 100}% errors or {UNHEALTHY_P95_MS / 1000}s p95
          </p>
          <p>
            <strong className="text-foreground">Insufficient data</strong>
            <br />
            under {INSUFFICIENT_DATA_MIN_REQUESTS} requests or a legacy latency bin crossing a
            threshold
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

const receivedFields = [
  ['batch_id', 'retry deduplication', 'short-lived', 'eligible for cleanup after 1 hour'],
  ['schema_version', 'contract validation', 'not stored', 'discarded after validation'],
  ['runtime', 'SDK and installation state', 'latest + aggregate', 'Node, Worker, Go, or OTel'],
  ['release', 'release comparison', 'aggregate / failure', 'failure value expires after 24 hours'],
  ['event_id', 'failure identity', 'failures only', 'queryable for 24 hours'],
  ['timestamp', 'windowing and freshness', 'aggregate / inventory / failure', 'no request content'],
  ['method', 'endpoint identity', 'inventory + aggregate + failure', 'uppercase HTTP method'],
  ['route', 'endpoint identity', 'inventory + aggregate + failure', 'normalized template only'],
  [
    'status_code',
    'counts and error classification',
    'aggregate / failure',
    'exact only for 4xx/5xx',
  ],
  ['duration_ms', 'latency histogram', 'aggregate / failure', 'exact only for 4xx/5xx'],
] as const;

const excludedFields = [
  'request bodies',
  'response bodies',
  'headers',
  'cookies',
  'query values',
  'route parameter values',
  'user identity',
  'logs and stack traces',
];

function formatTimestamp(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(new Date(timestamp));
}

const failureColumns = [
  'method',
  'normalized route',
  'status',
  'duration',
  'occurred',
  'release',
  'failure id',
].map((header) => ({ id: header, header, minWidth: '6rem' }));

function FailureDetail({
  failure,
  detailId,
}: {
  failure: FailureEventV1;
  detailId: string;
}): ReactElement {
  return (
    <TableRow className="bg-muted/25 hover:bg-muted/25">
      <TableCell colSpan={7} className="whitespace-normal p-4 sm:p-5">
        <div id={detailId} className="rounded-lg border bg-card p-4 sm:p-5">
          <div>
            <strong className="block text-sm">retained failure detail</strong>
            <span className="mt-1 block text-xs text-muted-foreground">
              exact fields kept for this failed request
            </span>
          </div>
          <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">endpoint</dt>
              <dd className="mt-1 text-sm">
                <code className="break-all">
                  {failure.method} {failure.route}
                </code>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">status</dt>
              <dd className="mt-1 text-sm font-medium">{failure.status_code}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">duration</dt>
              <dd className="mt-1 text-sm font-medium">
                {failure.duration_ms.toLocaleString()} ms
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">occurred</dt>
              <dd className="mt-1 text-sm">
                <time dateTime={new Date(failure.occurred_at).toISOString()}>
                  {formatTimestamp(failure.occurred_at)}
                </time>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">release</dt>
              <dd className="mt-1 text-sm">{failure.release ?? 'not reported'}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">failure id</dt>
              <dd className="mt-1 text-sm">
                <code className="break-all">{failure.failure_id}</code>
              </dd>
            </div>
          </dl>
          <p className="mt-4 border-t pt-4 text-xs leading-5 text-muted-foreground">
            No request body, headers, query values, route values, identity, logs, or stack traces
            were collected.
          </p>
        </div>
      </TableCell>
    </TableRow>
  );
}

function FailureRow({ failure }: { failure: FailureEventV1 }): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const detailId = `failure-detail-${failure.failure_id}`;
  const endpointLabel = `${failure.method} ${failure.route} ${failure.status_code}`;

  return (
    <>
      <TableRow aria-expanded={expanded}>
        <TableCell>
          <Badge variant="outline" className={methodClass(failure.method)}>
            {failure.method}
          </Badge>
        </TableCell>
        <TableCell>
          <code className="text-xs font-medium">{failure.route}</code>
        </TableCell>
        <TableCell>
          <Badge variant={failure.status_code >= 500 ? 'destructive' : 'secondary'}>
            {failure.status_code}
          </Badge>
        </TableCell>
        <TableCell className="tabular-nums">{failure.duration_ms.toLocaleString()} ms</TableCell>
        <TableCell className="text-muted-foreground" title={formatTimestamp(failure.occurred_at)}>
          {formatAge(failure.occurred_at)}
        </TableCell>
        <TableCell>{failure.release ?? '—'}</TableCell>
        <TableCell>
          <code className="block max-w-32 truncate text-xs" title={failure.failure_id}>
            {failure.failure_id}
          </code>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="mt-1 h-auto p-0 text-xs"
            aria-expanded={expanded}
            aria-controls={detailId}
            aria-label={`${expanded ? 'Hide' : 'View'} details for ${endpointLabel}`}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? 'hide details' : 'view details'}
          </Button>
        </TableCell>
      </TableRow>
      {expanded ? <FailureDetail failure={failure} detailId={detailId} /> : null}
    </>
  );
}

function DataReceived({
  project,
  ownerToken,
  windowKey,
}: {
  project: SavedProject;
  ownerToken: string;
  windowKey: Window;
}): ReactElement {
  const [data, setData] = useState<FailureQueryResponseV1 | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      setLoading(true);
      try {
        const url = apiUrl('/v1/failures');
        url.searchParams.set('app_id', project.appId);
        url.searchParams.set('environment_id', project.environmentId);
        url.searchParams.set('window', windowKey);
        url.searchParams.set('limit', '50');
        const next = (await loadOwnerJson(url, ownerToken)) as FailureQueryResponseV1;
        if (!cancelled) {
          setData(next);
          setError(null);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : 'could not load retained failures');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [ownerToken, project, refresh, windowKey]);

  return (
    <div className="space-y-5">
      <Card aria-labelledby="trust-statement-title" className="shadow-none">
        <CardHeader className="flex flex-col gap-5 sm:flex-row sm:items-start">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <ShieldCheck className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <CardTitle id="trust-statement-title" className="text-xl">
              every request counts. only failures leave a row.
            </CardTitle>
            <p className="mt-2 max-w-3xl text-sm leading-6 text-muted-foreground">
              2xx and 3xx requests are folded into counts and fixed latency buckets, then their
              individual events are discarded. 4xx and 5xx details remain queryable for 24 hours.
            </p>
          </div>
          <div className="grid shrink-0 grid-cols-3 gap-2" aria-label="Retention summary">
            {[
              ['10', 'accepted fields'],
              ['0', 'payload fields'],
              ['24h', 'max retention'],
            ].map(([value, label]) => (
              <div key={label} className="rounded-md border bg-muted/40 px-3 py-2 text-center">
                <strong className="block text-sm tabular-nums">{value}</strong>
                <span className="text-xs text-muted-foreground">{label}</span>
              </div>
            ))}
          </div>
        </CardHeader>
      </Card>

      <Card aria-busy={loading} className="overflow-hidden shadow-none">
        <CardHeader className="flex flex-row items-center justify-between gap-4 border-b">
          <div>
            <CardTitle className="text-base">latest retained failures</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              {data?.failures.length ?? 0} of up to 50 shown
              {data ? ` · refreshed ${formatAge(data.refreshed_at)}` : ''}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setRefresh((value) => value + 1)}>
            <RefreshCw />
            {loading ? 'refreshing…' : 'refresh'}
          </Button>
        </CardHeader>
        <CardContent className="p-0">
          {error ? (
            <Alert variant="destructive" className="m-4 w-auto">
              <AlertTriangle />
              <AlertTitle>failure details are unavailable</AlertTitle>
              <AlertDescription className="sm:flex-row sm:items-center sm:justify-between">
                <p>{error}. collection policy and aggregate metrics are unchanged.</p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRefresh((value) => value + 1)}
                >
                  try again
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {loading && !data ? (
            <div aria-label="Loading recent failures">
              <DataTableSkeleton columns={failureColumns} rows={3} />
            </div>
          ) : null}
          {!loading && !error && data?.failures.length === 0 ? (
            <Alert className="m-4 w-auto border-emerald-500/25 bg-emerald-500/5">
              <CheckCircle2 className="text-emerald-700 dark:text-emerald-400" />
              <AlertTitle>no retained failures in the last {WINDOW_LABELS[windowKey]}</AlertTitle>
              <AlertDescription>
                there are no individual 4xx or 5xx rows in this period. choose a longer period or
                check app health for the complete aggregate traffic picture.
              </AlertDescription>
            </Alert>
          ) : null}
          {data && data.failures.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>method</TableHead>
                  <TableHead>normalized route</TableHead>
                  <TableHead>status</TableHead>
                  <TableHead>duration</TableHead>
                  <TableHead>occurred</TableHead>
                  <TableHead>release</TableHead>
                  <TableHead>failure id</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.failures.map((failure) => (
                  <FailureRow key={failure.failure_id} failure={failure} />
                ))}
              </TableBody>
            </Table>
          ) : null}
        </CardContent>
      </Card>

      <Card aria-labelledby="field-ledger-title" className="overflow-hidden shadow-none">
        <CardHeader className="border-b">
          <CardTitle id="field-ledger-title" className="text-base">
            the complete accepted shape
          </CardTitle>
          <p className="text-sm leading-6 text-muted-foreground">
            Unknown fields make the entire batch fail validation. App Health does not silently
            accept extra request data.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            label="Accepted telemetry fields"
            data={[...receivedFields]}
            getRowId={(row) => row[0]}
            pageSize={receivedFields.length}
            maxHeight="none"
            columns={[
              {
                id: 'field',
                header: 'field',
                value: (row) => row[0],
                cell: (row) => <code className="text-xs">{row[0]}</code>,
                sortable: false,
                hideable: false,
              },
              ...['why it arrives', 'where it remains', 'boundary'].map((header, index) => ({
                id: header,
                header,
                value: (row: (typeof receivedFields)[number]) => row[index + 1],
                sortable: false,
                hideable: false,
                className: 'whitespace-normal',
              })),
            ]}
          />
        </CardContent>
      </Card>

      <Card aria-labelledby="excluded-data-title" className="shadow-none">
        <CardHeader className="flex flex-row items-start gap-4">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <EyeOff className="size-5" />
          </span>
          <div>
            <CardTitle id="excluded-data-title" className="text-base">
              never collected
            </CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              These fields are absent from the SDK contract and rejected by the ingest validator.
            </p>
          </div>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-wrap gap-2">
            {excludedFields.map((field) => (
              <li key={field}>
                <Badge variant="secondary" className="font-normal">
                  {field}
                </Badge>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Card className="shadow-none">
        <CardContent className="flex gap-3 p-4 text-xs leading-5 text-muted-foreground">
          <Database className="mt-0.5 size-4 shrink-0" />
          <p>
            Contract v1 is enforced by the ingest validator. Raw ingest keys are shown once; only a
            non-reversible verifier is stored. Batch IDs stop participating in deduplication after
            one hour. Failure rows stop being queryable after 24 hours and are queued for hourly
            deletion.{' '}
            <a
              className="font-medium text-foreground underline underline-offset-4"
              href="https://github.com/sass-maker/app-health/blob/main/packages/contracts/src/event.ts"
              target="_blank"
              rel="noopener noreferrer"
            >
              Inspect the source contract
            </a>
            .
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

const LEVEL_FILTER_LABELS: Record<LogLevel, string> = {
  debug: 'all levels',
  info: 'info and above',
  warn: 'warn and above',
  error: 'errors only',
};

const LEVEL_ICONS: Record<LogLevel, string> = { debug: '🔍', info: '🔔', warn: '⚠️', error: '🚨' };

function formatPropValue(value: StoredLogV1['props'][string]): string {
  return value === null ? 'null' : String(value);
}

function LogCell({ log, column }: { log: StoredLogV1; column: number }): ReactElement {
  const props = Object.entries(log.props);
  const cells = [
    <span key="0">
      <div className="flex flex-wrap gap-1.5">
        <Badge variant={log.level === 'error' ? 'destructive' : 'secondary'}>{log.level}</Badge>
        {log.source !== 'server' ? <Badge variant="outline">{log.source}</Badge> : null}
      </div>
    </span>,
    <span key="1">
      <span className="mr-2" aria-hidden="true">
        {log.icon ?? LEVEL_ICONS[log.level]}
      </span>
      <code className="text-xs font-medium">{log.event}</code>
    </span>,
    <span key="2" className="min-w-64 whitespace-normal">
      {log.title ? <strong className="block text-sm">{log.title}</strong> : null}
      {log.description ? <p className="text-sm text-muted-foreground">{log.description}</p> : null}
      {props.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Properties">
          {props.map(([key, value]) => (
            <li key={key} className="rounded bg-muted px-2 py-1 text-xs">
              <b>{key}</b> {formatPropValue(value)}
            </li>
          ))}
        </ul>
      ) : null}
    </span>,
    <span key="3" className="text-muted-foreground" title={formatTimestamp(log.timestamp)}>
      {formatAge(log.timestamp)}
    </span>,
  ];
  return cells[column]!;
}

const logColumns: DataColumn<StoredLogV1>[] = [
  {
    id: 'level',
    header: 'level',
    value: (log) => log.level,
    cell: (log) => <LogCell log={log} column={0} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'event',
    header: 'event',
    value: (log) => log.event,
    cell: (log) => <LogCell log={log} column={1} />,
    sortable: false,
    hideable: false,
  },
  {
    id: 'detail',
    header: 'detail',
    value: (log) => log.description,
    cell: (log) => <LogCell log={log} column={2} />,
    sortable: false,
    hideable: false,
    className: 'min-w-64 whitespace-normal',
  },
  {
    id: 'when',
    header: 'when',
    value: (log) => log.timestamp,
    cell: (log) => <LogCell log={log} column={3} />,
    sortable: false,
    hideable: false,
  },
];

function LogsSurface({
  data,
  error,
  loading,
  onRefresh,
}: {
  data: LogQueryResponseV1 | null;
  error: string | null;
  loading: boolean;
  onRefresh: () => void;
}): ReactElement {
  return (
    <CardContent className="p-0">
      {error ? (
        <Alert variant="destructive" className="m-4 w-auto">
          <AlertTriangle />
          <AlertTitle>logs are unavailable</AlertTitle>
          <AlertDescription className="sm:flex-row sm:items-center sm:justify-between">
            <p>{error}. your application is unaffected; log delivery fails open.</p>
            <Button variant="outline" size="sm" onClick={onRefresh}>
              try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {loading && !data ? (
        <div aria-label="Loading logs">
          <DataTableSkeleton columns={logColumns} rows={3} />
        </div>
      ) : null}
      {!loading && !error && data?.logs.length === 0 ? (
        <Alert className="m-4 w-auto">
          <Activity />
          <AlertTitle>no logs match</AlertTitle>
          <AlertDescription>
            send one from your app with <code>apphealth.log(&apos;signup&apos;, …)</code> or POST a
            batch to <code>/v1/logs</code> with your ingest key. it appears here within seconds.
          </AlertDescription>
        </Alert>
      ) : null}
      {data && data.logs.length > 0 ? (
        <DataTable
          label="application logs"
          data={data.logs}
          columns={logColumns}
          getRowId={(log) => log.log_id}
          pageSize={Math.max(1, data.logs.length)}
          maxHeight="none"
        />
      ) : null}
    </CardContent>
  );
}

/** Owner API URL scoped to the selected app and environment. */
function scopedUrl(path: string, project: SavedProject): URL {
  const url = apiUrl(path);
  url.searchParams.set('app_id', project.appId);
  url.searchParams.set('environment_id', project.environmentId);
  return url;
}

interface LogsFilters {
  level: LogLevel;
  source: LogSource | '';
  event: string;
}

interface LogsResult {
  data: LogQueryResponseV1 | null;
  error: string | null;
  loading: boolean;
}

function LogsView({
  project,
  ownerToken,
}: {
  project: SavedProject;
  ownerToken: string;
}): ReactElement {
  const [filters, setFilters] = useState<LogsFilters>({ level: 'debug', source: '', event: '' });
  const [result, setResult] = useState<LogsResult>({ data: null, error: null, loading: true });
  const [refresh, setRefresh] = useState(0);
  const previousQuery = useRef('');

  useEffect(() => {
    let cancelled = false;
    const url = scopedUrl('/v1/logs', project);
    url.searchParams.set('level', filters.level);
    if (filters.source) url.searchParams.set('source', filters.source);
    if (filters.event) url.searchParams.set('event', filters.event);
    url.searchParams.set('limit', '200');
    const changed = previousQuery.current !== url.href;
    previousQuery.current = url.href;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    setResult((previous) => ({ data: changed ? null : previous.data, error: null, loading: true }));
    loadOwnerJson(url, ownerToken, controller.signal)
      .then((data) => {
        const parsed = readDashboardResponse(data, LogQueryResponseV1Schema, 'logs');
        if (!cancelled && !controller.signal.aborted)
          setResult({ data: parsed, error: null, loading: false });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const error = cause instanceof Error ? cause.message : 'could not load logs';
        setResult((previous) => ({ ...previous, error, loading: false }));
      })
      .finally(() => window.clearTimeout(timeout));
    const stopPolling = pollWhileVisible(() => setRefresh((value) => value + 1), 10_000);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timeout);
      stopPolling();
    };
  }, [ownerToken, project, filters, refresh]);

  const { data, error, loading } = result;
  const bump = () => setRefresh((value) => value + 1);
  return (
    <div className="space-y-5" aria-busy={loading}>
      <Card className="overflow-hidden shadow-none">
        <LogsToolbar
          data={data}
          loading={loading}
          filters={filters}
          onFilters={setFilters}
          onRefresh={bump}
        />
        <LogsSurface data={data} error={error} loading={loading} onRefresh={bump} />
      </Card>
      <PublicKeysPanel project={project} ownerToken={ownerToken} purpose="logs" />
    </div>
  );
}

function LogsToolbar({
  data,
  loading,
  filters,
  onFilters,
  onRefresh,
}: {
  data: LogQueryResponseV1 | null;
  loading: boolean;
  filters: LogsFilters;
  onFilters: (update: (previous: LogsFilters) => LogsFilters) => void;
  onRefresh: () => void;
}): ReactElement {
  return (
    <CardHeader className="gap-5 border-b lg:flex-row lg:items-end lg:justify-between">
      <div>
        <CardTitle className="text-base">application logs</CardTitle>
        <p className="mt-1 text-xs text-muted-foreground">
          {data?.logs.length ?? 0} shown · kept {data?.retention_days ?? 30} days
          {data ? ` · refreshed ${formatAge(data.refreshed_at)}` : ''}
        </p>
      </div>
      <form
        className="grid gap-3 sm:grid-cols-2 lg:flex lg:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          const next = String(new FormData(event.currentTarget).get('event') ?? '').trim();
          onFilters((previous) => ({ ...previous, event: next }));
        }}
      >
        <FilterBar className="items-end">
          <div className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            <span>level</span>
            <Select
              value={filters.level}
              onValueChange={(value) =>
                onFilters((previous) => ({ ...previous, level: value as LogLevel }))
              }
            >
              <SelectTrigger aria-label="Minimum level" className="w-full bg-background lg:w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LOG_LEVELS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {LEVEL_FILTER_LABELS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            <span>source</span>
            <Select
              value={filters.source || 'all'}
              onValueChange={(value) =>
                onFilters((previous) => ({
                  ...previous,
                  source: value === 'all' ? '' : (value as LogSource),
                }))
              }
            >
              <SelectTrigger aria-label="Source" className="w-full bg-background lg:w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">all sources</SelectItem>
                {LOG_SOURCES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value === 'server'
                      ? 'server only'
                      : value === 'native'
                        ? 'native only'
                        : 'browser only'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            event
            <Input
              name="event"
              aria-label="Event name"
              placeholder="signup"
              defaultValue={filters.event}
              className="h-10"
            />
          </label>
          <Button type="submit" variant="outline" size="sm" className="h-10">
            apply
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-10" onClick={onRefresh}>
            <RefreshCw />
            {loading ? 'refreshing…' : 'refresh'}
          </Button>
        </FilterBar>
      </form>
    </CardHeader>
  );
}

interface PublicKeysState {
  keys: PublicLogKeyV1[];
  created: CreatePublicLogKeyResponseV1 | null;
  error: string | null;
}

type BrowserKeyPurpose = 'analytics' | 'logs' | 'combined';

const BROWSER_KEY_COPY: Record<BrowserKeyPurpose, { intro: string; summary: string }> = {
  analytics: {
    intro:
      'create an origin-bound public key, then install the generated tracker on your website. it records page views and active browser sessions; your code sends only the named events you choose.',
    summary: 'browser tracker keys',
  },
  logs: {
    intro:
      'create an origin-bound public key for explicit browser logs. use it for client errors and product moments that your server cannot observe.',
    summary: 'browser logging keys',
  },
  combined: {
    intro:
      'create an origin-bound public key for browser analytics or explicit browser logs. the key is safe to ship only from the origins you allow.',
    summary: 'public browser keys',
  },
};

const parseOrigins = (value: string): string[] =>
  value
    .split(/[\s,]+/)
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);

interface PublicKeysPanelProps {
  project: SavedProject;
  ownerToken: string;
  installMode?: boolean;
  eyebrow?: string;
  title?: string;
  purpose?: BrowserKeyPurpose;
}

function PublicKeysPanel(props: PublicKeysPanelProps): ReactElement {
  const { role } = useWorkspaceScope();
  if (!workspaceCanManage(role))
    return (
      <p className="rounded-lg border p-4 text-sm text-muted-foreground">
        Browser key setup requires confirmed editor or owner access.
      </p>
    );
  return createElement(PublicKeysContent, props);
}
function PublicKeysContent(props: PublicKeysPanelProps): ReactElement {
  const {
    project,
    ownerToken,
    installMode = false,
    eyebrow = 'browser analytics setup',
    title,
    purpose = 'analytics',
  } = props;
  const [state, setState] = useState<PublicKeysState>({ keys: [], created: null, error: null });
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const url = apiUrl('/v1/public-keys');
    url.searchParams.set('app_id', project.appId);
    loadOwnerJson(url, ownerToken)
      .then((body) => {
        if (cancelled) return;
        const keys = (body as ListPublicLogKeysResponseV1).keys.filter(
          (key) => key.environment_id === project.environmentId,
        );
        setState((previous) => ({ ...previous, keys, error: null }));
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const error = cause instanceof Error ? cause.message : 'could not load browser keys';
        setState((previous) => ({ ...previous, error }));
      });
    return () => {
      cancelled = true;
    };
  }, [ownerToken, project, refresh]);

  async function create(origins: string[]): Promise<void> {
    try {
      const response = await ownerFetch('/v1/public-keys', ownerToken, {
        method: 'POST',
        body: JSON.stringify({
          app_id: project.appId,
          environment_id: project.environmentId,
          allowed_origins: origins,
        }),
      });
      if (!response.ok) throw new Error(`API returned ${response.status}`);
      const created = (await response.json()) as CreatePublicLogKeyResponseV1;
      setState((previous) => ({ ...previous, created, error: null }));
      setRefresh((value) => value + 1);
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : 'could not create browser key';
      setState((previous) => ({ ...previous, error }));
    }
  }

  async function revoke(keyId: string): Promise<void> {
    try {
      const response = await ownerFetch(`/v1/public-keys/${keyId}/revoke`, ownerToken, {
        method: 'POST',
      });
      if (!response.ok) throw new Error(`API returned ${response.status}`);
      setState((previous) => ({ ...previous, error: null }));
      setRefresh((value) => value + 1);
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : 'could not revoke browser key';
      setState((previous) => ({ ...previous, error }));
    }
  }

  const content = (
    <div className="space-y-5">
      <p className="text-sm leading-6 text-muted-foreground">{BROWSER_KEY_COPY[purpose].intro}</p>
      <PublicKeyForm onCreate={create} />
      {state.error ? (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>browser key request failed</AlertTitle>
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      ) : null}
      {state.created ? (
        <PublicKeyReveal
          created={state.created}
          project={project}
          environment={project.environment}
          purpose={purpose}
        />
      ) : null}
      <PublicKeyList keys={state.keys} onRevoke={revoke} />
    </div>
  );
  if (installMode)
    return (
      <Card className="max-w-4xl shadow-none">
        <CardHeader className="border-b">
          <p className="text-xs font-semibold  tracking-[0.16em] text-primary">{eyebrow}</p>
          <CardTitle className="text-xl">{title ?? `Connect ${project.name}`}</CardTitle>
          <p className="text-sm text-muted-foreground">
            Environment: {project.environment} · keys are restricted to the origins you enter.
          </p>
        </CardHeader>
        <CardContent className="pt-6">{content}</CardContent>
      </Card>
    );
  return (
    <Card className="shadow-none">
      <details>
        <summary className="flex min-h-14 cursor-pointer items-center px-6 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
          {BROWSER_KEY_COPY[purpose].summary} (
          {state.keys.filter((key) => key.revoked_at === null).length} active)
        </summary>
        <CardContent className="border-t pt-5">{content}</CardContent>
      </details>
    </Card>
  );
}

function PublicKeyForm({
  onCreate,
}: {
  onCreate: (origins: string[]) => Promise<void>;
}): ReactElement {
  return (
    <form
      className="flex flex-col gap-3 sm:flex-row sm:items-end"
      onSubmit={(event) => {
        event.preventDefault();
        const origins = parseOrigins(
          String(new FormData(event.currentTarget).get('origins') ?? ''),
        );
        if (origins.length > 0) void onCreate(origins);
      }}
    >
      <label className="grid flex-1 gap-2 text-sm font-medium">
        allowed origins
        <Input
          name="origins"
          aria-label="Allowed origins"
          placeholder="https://example.com, http://localhost:5173"
          required
        />
      </label>
      <Button type="submit" variant="outline" className="h-10">
        create browser key
      </Button>
    </form>
  );
}

function PublicKeyReveal({
  created,
  project,
  environment,
  purpose,
}: {
  created: CreatePublicLogKeyResponseV1;
  project: SavedProject;
  environment: string;
  purpose: BrowserKeyPurpose;
}): ReactElement {
  const [identityMode, setIdentityMode] = useState('persistent');
  const logsSnippet = `import { createWebLogger } from '@saas-maker/app-health/web';\n\nconst logs = createWebLogger({\n  publicKey: '${created.key}',\n  environment: ${JSON.stringify(environment)},\n  endpoint: '${INGEST_ORIGIN}/v1/logs',\n});\n\nlogs.warn('network.retry_scheduled', { props: { attempt: 2 } });`;
  const analyticsSnippet = `<script defer src="${location.origin}/tracker.js" data-key="${created.key}" data-project="${created.record.app_id}" data-identity="${identityMode}" data-endpoint="${INGEST_ORIGIN}/v1/browser"></script>\n\n<!-- After the tracker loads: window.appHealth.track('signup.completed') -->`;
  return (
    <div className="space-y-3 rounded-lg border border-primary/25 bg-primary/5 p-4">
      <strong className="block text-sm">copy this key now; it is shown once.</strong>
      <code className="block break-all rounded-md bg-muted p-3 text-xs">{created.key}</code>
      {purpose !== 'logs' ? (
        <>
          <p className="text-sm font-medium">
            Page views, live sessions, and named analytics events
          </p>
          <IdentitySelect
            label="Visitor recognition"
            value={identityMode}
            onValueChange={setIdentityMode}
            options={[
              { value: 'persistent', label: 'persistent anonymous visitors' },
              { value: 'session', label: 'session only' },
            ]}
          />
          <p className="text-xs text-muted-foreground">
            This choice is saved in the script you install. Persistent IDs recognize the same
            browser for up to 90 days within this project. Session-only tracking omits visitor IDs.
          </p>
          <pre className="overflow-x-auto rounded-md bg-zinc-950 p-4 text-xs leading-6 text-zinc-100">
            <code>{analyticsSnippet}</code>
          </pre>
          <AgentSetupPrompt
            project={project}
            capabilities={['analytics']}
            publicKey={created.key}
            analyticsSnippet={analyticsSnippet}
          />
        </>
      ) : null}
      {purpose !== 'analytics' ? (
        <>
          <p className="text-sm font-medium">
            {purpose === 'combined' ? 'structured browser logs' : 'send a browser log'}
          </p>
          <pre className="overflow-x-auto rounded-md bg-zinc-950 p-4 text-xs leading-6 text-zinc-100">
            <code>{logsSnippet}</code>
          </pre>
        </>
      ) : null}
    </div>
  );
}

function PublicKeyList({
  keys,
  onRevoke,
}: {
  keys: PublicLogKeyV1[];
  onRevoke: (keyId: string) => Promise<void>;
}): ReactElement {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  async function confirmRevoke(keyId: string): Promise<void> {
    setPendingKey(keyId);
    await onRevoke(keyId);
    setPendingKey(null);
    setOpenKey(null);
  }
  if (keys.length === 0)
    return (
      <p className="text-xs text-muted-foreground">No browser keys for this environment yet.</p>
    );
  return (
    <ul className="space-y-2">
      {keys.map((key) => (
        <li key={key.id} className="flex items-center gap-4 rounded-md border p-3">
          <div className="min-w-0 flex-1">
            <code className="block truncate text-xs">{key.id}</code>
            <span className="block truncate text-xs text-muted-foreground">
              {key.allowed_origins.join(', ')}
            </span>
          </div>
          {key.revoked_at === null ? (
            <AlertDialog
              open={openKey === key.id}
              onOpenChange={(open) => setOpenKey(open ? key.id : null)}
            >
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Revoke browser key ${key.id}`}
                >
                  revoke
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>revoke this browser key?</AlertDialogTitle>
                  <AlertDialogDescription>
                    browser analytics and logs from {key.allowed_origins.join(', ')} will stop until
                    that site receives another active key.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>cancel</AlertDialogCancel>
                  <AlertDialogAction
                    variant="destructive"
                    disabled={pendingKey === key.id}
                    onClick={(event) => {
                      event.preventDefault();
                      void confirmRevoke(key.id);
                    }}
                  >
                    {pendingKey === key.id ? 'revoking…' : 'revoke key'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : (
            <span className="text-xs text-muted-foreground">
              revoked {formatAge(key.revoked_at)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

const CAPABILITY_COPY: Record<
  CapabilityId,
  { title: string; description: string; icon: typeof Activity }
> = {
  analytics: {
    title: 'web analytics',
    description: 'page views, live sessions, sources, and named product events.',
    icon: BarChart3,
  },
  endpoints: {
    title: 'API monitoring',
    description: 'request volume, error rate, and latency from your application routes.',
    icon: Activity,
  },
  logs: {
    title: 'logs',
    description: 'structured diagnostic records from browsers and servers, organized by level.',
    icon: SlidersHorizontal,
  },
};

type CapabilityController = ReturnType<typeof useEnvironmentCapabilities>;

function CapabilityErrorNotice({
  message,
  onRetry,
  title = 'capability status could not be updated',
}: {
  message: string;
  onRetry: () => void;
  title?: string;
}): ReactElement {
  return (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="sm:flex-row sm:items-center sm:justify-between">
        <p>{message}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function CapabilityStatus({ state }: { state: EnvironmentCapabilities['capabilities'][number] }) {
  if (state.first_received_at !== null)
    return (
      <Badge variant="secondary" className="font-normal">
        receiving data
      </Badge>
    );
  if (state.enabled)
    return (
      <Badge variant="outline" className="font-normal">
        setup required
      </Badge>
    );
  return (
    <Badge variant="outline" className="font-normal text-muted-foreground">
      not enabled
    </Badge>
  );
}

function CapabilitySettings({
  controller,
  onOpen,
}: {
  controller: CapabilityController;
  onOpen: (id: CapabilityId) => void;
}): ReactElement {
  if (controller.loading && !controller.data)
    return <Skeleton className="h-64 w-full" aria-label="Loading capabilities" />;
  if (!controller.data)
    return (
      <CapabilityErrorNotice
        title="capability status is unavailable"
        message={controller.error || 'App Health could not load this environment.'}
        onRetry={controller.reload}
      />
    );
  const enabled = controller.data.capabilities
    .filter((item) => item.enabled)
    .map((item) => item.id);
  async function open(state: EnvironmentCapabilities['capabilities'][number]): Promise<void> {
    if (state.enabled) return onOpen(state.id);
    if (await controller.save([...enabled, state.id])) onOpen(state.id);
  }
  return (
    <Card className="shadow-none">
      <CardHeader className="border-b">
        <CardTitle className="text-base">capabilities in this environment</CardTitle>
        <p className="text-sm leading-6 text-muted-foreground">
          Choose which tools collect data for this environment. Every tool stays reachable with
          setup guidance, and incoming valid data activates its capability automatically.
        </p>
      </CardHeader>
      <CardContent className="space-y-4 pt-5">
        {controller.error ? (
          <CapabilityErrorNotice message={controller.error} onRetry={controller.reload} />
        ) : null}
        <div className="grid gap-3 lg:grid-cols-3">
          {controller.data.capabilities.map((state) => {
            const copy = CAPABILITY_COPY[state.id];
            const Icon = copy.icon;
            return (
              <Card key={state.id} className="shadow-none">
                <CardContent className="space-y-4 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <span className="flex size-9 items-center justify-center rounded-md bg-muted">
                      <Icon className="size-4 text-muted-foreground" />
                    </span>
                    <CapabilityStatus state={state} />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold">{copy.title}</h3>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {copy.description}
                    </p>
                  </div>
                  {state.last_received_at !== null ? (
                    <p className="text-xs text-muted-foreground">
                      Last valid data {formatAge(state.last_received_at)}
                    </p>
                  ) : null}
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={controller.saving}
                      onClick={() => void open(state)}
                    >
                      {state.first_received_at === null ? 'open setup' : 'open report'}
                    </Button>
                    <Button
                      size="sm"
                      variant={state.enabled ? 'secondary' : 'default'}
                      disabled={controller.saving}
                      aria-pressed={state.enabled}
                      onClick={() =>
                        void controller.save(
                          state.enabled
                            ? enabled.filter((id) => id !== state.id)
                            : [...enabled, state.id],
                        )
                      }
                    >
                      {state.enabled ? 'disable' : 'enable'}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

function OneTimeEnvironmentKey({ result }: { result: EnvironmentKeyResponse }): ReactElement {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  async function copy(): Promise<void> {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(result.key.key);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  }
  return (
    <div className="space-y-3">
      <Alert className="border-primary/25 bg-primary/5">
        <KeyRound />
        <AlertTitle>save the private key for {result.environment.name}</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>this environment-scoped key is shown once and stays only in memory on this page.</p>
          <code className="block break-all rounded-md bg-muted p-3 text-xs text-foreground">
            {result.key.key}
          </code>
          <Button size="sm" variant="outline" onClick={() => void copy()}>
            {copied ? 'copied' : 'copy private key'}
          </Button>
        </AlertDescription>
      </Alert>
      {copyFailed ? <CopyFallback subject="key" /> : null}
    </div>
  );
}

function PrivateKeySummary({
  current,
}: {
  current: EnvironmentCapabilities['private_key'];
}): ReactElement {
  if (!current)
    return <p className="text-sm text-muted-foreground">No active private key is available.</p>;
  return (
    <div className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <code className="block truncate text-xs">{current.id}</code>
        <p className="mt-1 text-xs text-muted-foreground">
          {current.environment_id === null
            ? 'legacy project-wide key · preserved for compatibility'
            : `Environment key · created ${formatAge(current.created_at)}`}
        </p>
      </div>
      <Badge variant="secondary" className="w-fit font-normal">
        active
      </Badge>
    </div>
  );
}

interface PrivateKeyActionProps {
  replacesEnvironmentKey: boolean;
  pending: boolean;
  confirming: boolean;
  error: string;
  scopeLabel: string;
  onConfirming: (open: boolean) => void;
  onIssue: () => Promise<boolean>;
}

function PrivateKeyAction(props: PrivateKeyActionProps): ReactElement {
  const { replacesEnvironmentKey, pending, confirming, error, scopeLabel, onConfirming, onIssue } =
    props;
  const actionContainerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!confirming || !error || pending) return;
    const timeout = window.setTimeout(() => {
      actionContainerRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    });
    return () => window.clearTimeout(timeout);
  }, [confirming, error, pending]);
  async function replace(): Promise<void> {
    if (await onIssue()) onConfirming(false);
  }
  if (!replacesEnvironmentKey)
    return (
      <Button variant="outline" disabled={pending} onClick={() => void onIssue()}>
        {pending ? 'creating…' : 'create environment key'}
      </Button>
    );
  return (
    <AlertDialog open={confirming} onOpenChange={onConfirming}>
      <AlertDialogTrigger asChild>
        <Button ref={triggerRef} variant="outline">
          replace environment key
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          triggerRef.current?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>replace the key for {scopeLabel}?</AlertDialogTitle>
          <AlertDialogDescription>
            this replaces only the private key for {scopeLabel}. the current key will stop accepting
            writes, so update every server using it with the new one-time value.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {error ? (
            <Alert variant="destructive" className="mb-2 text-left sm:mr-auto">
              <AlertTriangle />
              <AlertTitle>private key request failed</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <AlertDialogCancel>cancel</AlertDialogCancel>
          <div ref={actionContainerRef} className="contents">
            <AlertDialogAction
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void replace();
              }}
            >
              {pending ? 'replacing…' : 'replace key'}
            </AlertDialogAction>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function PrivateKeyManager({
  project,
  ownerToken,
  controller,
}: {
  project: SavedProject;
  ownerToken: string;
  controller: CapabilityController;
}): ReactElement {
  const [result, setResult] = useState<EnvironmentKeyResponse | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const current = controller.data?.private_key ?? null;
  const replacesEnvironmentKey = current?.environment_id === project.environmentId;
  async function issue(): Promise<boolean> {
    setPending(true);
    setError('');
    try {
      const response = await ownerFetch(
        `/v1/apps/${encodeURIComponent(project.appId)}/environments/${encodeURIComponent(project.environmentId)}/keys`,
        ownerToken,
        { method: 'POST' },
      );
      if (!response.ok) throw new Error(`API returned ${response.status}`);
      const parsed = EnvironmentKeyResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error('the key response was invalid');
      setResult(parsed.data);
      controller.reload();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'could not issue a private key');
      return false;
    } finally {
      setPending(false);
    }
  }
  return (
    <Card className="shadow-none">
      <CardHeader className="border-b">
        <CardTitle className="text-base">private server key</CardTitle>
        <p className="text-sm text-muted-foreground">
          Write-only access for endpoint summaries and explicit server logs in {project.environment}
          .
        </p>
      </CardHeader>
      <CardContent className="space-y-4 pt-5">
        <PrivateKeySummary current={current} />
        {error && !replacesEnvironmentKey ? (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>private key request failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {result ? <OneTimeEnvironmentKey result={result} /> : null}
        <PrivateKeyAction
          replacesEnvironmentKey={replacesEnvironmentKey}
          pending={pending}
          confirming={confirming}
          error={error}
          scopeLabel={`${project.name} / ${project.environment}`}
          onConfirming={setConfirming}
          onIssue={issue}
        />
      </CardContent>
    </Card>
  );
}

interface EnvironmentManagerProps {
  project: SavedProject;
  projects: SavedProject[];
  ownerToken: string;
  onCreated: (environment: SavedProject) => void;
}

function EnvironmentManager(props: EnvironmentManagerProps): ReactElement {
  const { project, projects, ownerToken, onCreated } = props;
  const [name, setName] = useState('');
  const [result, setResult] = useState<EnvironmentKeyResponse | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const environments = projects.filter((candidate) => candidate.appId === project.appId);
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setPending(true);
    setError('');
    try {
      const response = await ownerFetch(
        `/v1/apps/${encodeURIComponent(project.appId)}/environments`,
        ownerToken,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        },
      );
      if (!response.ok) throw new Error(`API returned ${response.status}`);
      const parsed = EnvironmentKeyResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error('the environment response was invalid');
      setResult(parsed.data);
      setName('');
      onCreated({
        appId: project.appId,
        environmentId: parsed.data.environment.id,
        name: project.name,
        environment: parsed.data.environment.name,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'could not add the environment');
    } finally {
      setPending(false);
    }
  }
  return (
    <Card className="shadow-none">
      <CardHeader className="border-b">
        <CardTitle className="text-base">environments</CardTitle>
        <p className="text-sm text-muted-foreground">
          Each environment keeps its own capabilities, reports, and write-only keys.
        </p>
      </CardHeader>
      <CardContent className="space-y-5 pt-5">
        <div className="flex flex-wrap gap-2">
          {environments.map((environment) => (
            <Badge
              key={environment.environmentId}
              variant={environment.environmentId === project.environmentId ? 'default' : 'outline'}
              className="font-normal"
            >
              {environment.environment}
            </Badge>
          ))}
        </div>
        <EnvironmentCreateForm name={name} pending={pending} onName={setName} onSubmit={submit} />
        {error ? (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>environment could not be added</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {result ? <OneTimeEnvironmentKey result={result} /> : null}
      </CardContent>
    </Card>
  );
}

interface ProjectSettingsActions {
  onEnvironmentCreated: (environment: SavedProject) => void;
  onOpen: (id: CapabilityId) => void;
}

interface ProjectSettingsProps {
  project: SavedProject;
  projects: SavedProject[];
  ownerToken: string;
  controller: CapabilityController;
  actions: ProjectSettingsActions;
}

const ProjectSettings = (props: ProjectSettingsProps): ReactElement => {
  const { project, projects, ownerToken, controller, actions } = props;
  const scope = useWorkspaceScope();
  return (
    <div className="space-y-5">
      <Alert>
        <Globe2 />
        <AlertTitle>
          workspace / {project.name} / {project.environment}
        </AlertTitle>
        <AlertDescription>
          settings on this page apply only to the selected environment.
        </AlertDescription>
      </Alert>
      <WorkspacePanel ownerToken={ownerToken} project={project} projects={projects} />
      {workspaceCanManage(scope.role) ? (
        <>
          <CapabilitySettings controller={controller} onOpen={actions.onOpen} />
          <div className="grid gap-5 xl:grid-cols-2">
            <EnvironmentManager
              project={project}
              projects={projects}
              ownerToken={ownerToken}
              onCreated={actions.onEnvironmentCreated}
            />
            <PrivateKeyManager project={project} ownerToken={ownerToken} controller={controller} />
          </div>
          <PaymentConnections
            key={`payments/${project.appId}/${project.environmentId}/${ownerToken}`}
            project={project}
            projects={projects}
            ownerToken={ownerToken}
            ingestOrigin={INGEST_ORIGIN}
          />
          <AnalyticsSharing
            key={`${project.appId}/${project.environmentId}`}
            project={project}
            ownerToken={ownerToken}
          />
          <NativeKeys
            key={`native/${project.appId}/${project.environmentId}/${ownerToken}`}
            project={project}
            ownerToken={ownerToken}
            ingestOrigin={INGEST_ORIGIN}
          />
          <PublicKeysPanel
            project={project}
            ownerToken={ownerToken}
            installMode={true}
            eyebrow="public environment keys"
            title="browser analytics and logs"
            purpose="combined"
          />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">You have read-only workspace access.</p>
      )}
    </div>
  );
};

interface CapabilityBoundaryProps {
  id: CapabilityId;
  displayTitle?: string;
  allowBeforeFirstReceipt?: boolean;
  project: SavedProject;
  ownerToken: string;
  controller: CapabilityController;
  onManage: () => void;
  children: ReactNode;
}

function CapabilityBoundary(props: CapabilityBoundaryProps): ReactElement {
  const { id, displayTitle, project, ownerToken, controller, onManage, children } = props;
  const capabilityTitle = displayTitle ?? CAPABILITY_COPY[id].title;
  if (controller.loading && !controller.data)
    return <Skeleton className="h-64 w-full" aria-label="Loading capability status" />;
  if (!controller.data)
    return (
      <CapabilityErrorNotice
        title="capability status is unavailable"
        message={controller.error || 'App Health could not load this environment.'}
        onRetry={controller.reload}
      />
    );
  const state = controller.data.capabilities.find((item) => item.id === id);
  if (!state)
    return (
      <CapabilityErrorNotice
        title="capability status is incomplete"
        message="Refresh this environment before continuing."
        onRetry={controller.reload}
      />
    );
  if (!state.enabled)
    return (
      <div className="space-y-4">
        {controller.error ? (
          <CapabilityErrorNotice message={controller.error} onRetry={controller.reload} />
        ) : null}
        <Card className="shadow-none">
          <CardContent className="flex flex-col items-start gap-4 p-6">
            <Badge variant="outline">not enabled</Badge>
            <div>
              <h2 className="text-lg font-semibold">{capabilityTitle} is not selected</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Enable it for {project.environment} to open setup or view previously received data.
                Disabling this preference never rejects incoming data.
              </p>
            </div>
            <Button
              disabled={controller.saving}
              onClick={() =>
                void controller.save([
                  ...controller
                    .data!.capabilities.filter((item) => item.enabled)
                    .map((item) => item.id),
                  id,
                ])
              }
            >
              enable {capabilityTitle}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  if (state.first_received_at === null)
    return (
      <div className="space-y-4">
        {controller.error ? (
          <CapabilityErrorNotice message={controller.error} onRetry={controller.reload} />
        ) : null}
        <CapabilitySetup
          id={id}
          displayTitle={displayTitle}
          project={project}
          ownerToken={ownerToken}
          privateKey={controller.data.private_key}
          onManage={onManage}
        />
        {props.allowBeforeFirstReceipt ? children : null}
      </div>
    );
  return (
    <div className="space-y-4">
      {controller.error ? (
        <CapabilityErrorNotice message={controller.error} onRetry={controller.reload} />
      ) : null}
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="secondary" className="font-normal">
          connected
        </Badge>
        first valid data {formatAge(state.first_received_at)} · last valid data{' '}
        {state.last_received_at === null ? 'unknown' : formatAge(state.last_received_at)}
      </p>
      {children}
    </div>
  );
}

function ServerCapabilitySetup({
  id,
  project,
  privateKey,
  onManage,
}: {
  id: 'endpoints' | 'logs';
  project: SavedProject;
  privateKey: EnvironmentCapabilities['private_key'];
  onManage: () => void;
}): ReactElement {
  const snippet =
    id === 'endpoints'
      ? `import { createAppHealthClient } from '@saas-maker/app-health';\nimport { honoMiddleware } from '@saas-maker/app-health/hono';\n\napp.use('*', honoMiddleware({\n  client: (c) => createAppHealthClient({\n    key: c.env.APP_HEALTH_INGEST_KEY,\n    environment: ${JSON.stringify(project.environment)},\n    endpoint: '${INGEST_ORIGIN}/v1/ingest',\n    runtime: 'worker',\n    disableTimer: true,\n  }),\n}));`
      : `import { createAppHealthClient } from '@saas-maker/app-health';\n\ninterface Env { APP_HEALTH_INGEST_KEY: string }\n\nexport default {\n  fetch(_request: Request, env: Env, ctx: ExecutionContext) {\n    const appHealth = createAppHealthClient({\n      key: env.APP_HEALTH_INGEST_KEY,\n      environment: ${JSON.stringify(project.environment)},\n      endpoint: '${INGEST_ORIGIN}/v1/ingest',\n      runtime: 'worker',\n      disableTimer: true,\n    });\n    appHealth.log('worker.request_failed', { title: 'Upstream request failed' });\n    ctx.waitUntil(appHealth.flush());\n    return new Response('ok');\n  },\n};`;
  return (
    <Card className="shadow-none">
      <CardHeader className="border-b">
        <p className="text-xs font-semibold  tracking-[0.16em] text-primary">
          Cloudflare Worker · Hono
        </p>
        <CardTitle className="text-base">
          {id === 'endpoints' ? 'connect API monitoring' : 'send a server log'}
        </CardTitle>
        <p className="text-sm leading-6 text-muted-foreground">
          {privateKey
            ? `An active ${privateKey.environment_id === null ? 'legacy project' : 'environment'} key exists. Read its saved value from the APP_HEALTH_INGEST_KEY secret.`
            : 'create a private environment key, save its one-time value as APP_HEALTH_INGEST_KEY, then add this integration.'}
        </p>
      </CardHeader>
      <CardContent className="space-y-4 pt-5">
        <pre className="overflow-x-auto rounded-md bg-zinc-950 p-4 text-xs leading-6 text-zinc-100">
          <code>{snippet}</code>
        </pre>
        <p className="text-xs leading-5 text-muted-foreground">
          Private keys stay in server secrets. The browser setup above uses a separate public,
          origin-bound key.
        </p>
        <Button variant="outline" onClick={onManage}>
          manage private key
        </Button>
      </CardContent>
    </Card>
  );
}

function CapabilitySetup(props: Parameters<typeof CapabilitySetupContent>[0]): ReactElement {
  const { role } = useWorkspaceScope();
  if (!workspaceCanManage(role))
    return (
      <p className="rounded-lg border p-4 text-sm text-muted-foreground">
        Project setup requires confirmed editor or owner access.
      </p>
    );
  return createElement(CapabilitySetupContent, props);
}
function CapabilitySetupContent(props: {
  id: CapabilityId;
  displayTitle?: string;
  project: SavedProject;
  ownerToken: string;
  privateKey: EnvironmentCapabilities['private_key'];
  onManage: () => void;
}): ReactElement {
  const { id, displayTitle, project, ownerToken, privateKey, onManage } = props;
  const copy = {
    ...CAPABILITY_COPY[id],
    title: displayTitle ?? CAPABILITY_COPY[id].title,
  };
  return (
    <div className="space-y-5">
      <Alert>
        <Clock3 />
        <AlertTitle>waiting for the first valid {copy.title.toLowerCase()} event</AlertTitle>
        <AlertDescription>
          setup stays here until App Health accepts valid data for {project.name} /{' '}
          {project.environment}. failed validation or delivery never marks it connected.
        </AlertDescription>
      </Alert>
      <AgentSetupPrompt project={project} capabilities={[id]} />
      {id === 'analytics' || id === 'logs' ? (
        <PublicKeysPanel
          project={project}
          ownerToken={ownerToken}
          installMode
          eyebrow={id === 'analytics' ? 'public browser key' : 'browser log key'}
          title={id === 'analytics' ? `install ${copy.title.toLowerCase()}` : 'send browser logs'}
          purpose={id === 'logs' ? 'logs' : 'analytics'}
        />
      ) : null}
      {id === 'endpoints' || id === 'logs' ? (
        <ServerCapabilitySetup
          id={id}
          project={project}
          privateKey={privateKey}
          onManage={onManage}
        />
      ) : null}
    </div>
  );
}

interface DashboardHandlers {
  onProjectChange: (project: SavedProject) => void;
  onReset: () => void;
  onLock: () => void;
  accountSession: boolean;
  onEnvironmentCreated: (environment: SavedProject) => void;
}

function viewFromHash(): DashboardView {
  const saved = location.hash.slice(1);
  return Object.hasOwn(DASHBOARD_PAGES, saved) ? (saved as DashboardView) : 'analytics';
}

function useEndpointData(
  project: SavedProject,
  ownerToken: string,
  windowKey: Window,
  enabled: boolean,
) {
  const [data, setData] = useState<EndpointQueryResponseV1 | null>(null);
  const [status, setStatus] = useState<InstallationStatusV1 | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let inFlight = false;
    let activeController: AbortController | null = null;
    let activeTimeout: number | undefined;

    setData(null);
    setStatus(null);
    setError(null);
    setLoading(true);

    async function load(): Promise<void> {
      if (inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      activeTimeout = window.setTimeout(() => controller.abort(), 8_000);
      try {
        const endpointsUrl = apiUrl('/v1/endpoints');
        endpointsUrl.searchParams.set('app_id', project.appId);
        endpointsUrl.searchParams.set('environment_id', project.environmentId);
        endpointsUrl.searchParams.set('window', windowKey);
        const statusUrl = apiUrl('/v1/installation/status');
        statusUrl.searchParams.set('app_id', project.appId);
        statusUrl.searchParams.set('environment_id', project.environmentId);
        const [endpointResponse, statusResponse] = await Promise.all([
          ownerFetch(endpointsUrl, ownerToken, { signal: controller.signal }),
          ownerFetch(statusUrl, ownerToken, { signal: controller.signal }),
        ]);
        if (!endpointResponse.ok || !statusResponse.ok)
          throw new Error(
            `API returned ${!endpointResponse.ok ? endpointResponse.status : statusResponse.status}`,
          );
        const nextData = readDashboardResponse(
          await endpointResponse.json(),
          EndpointQueryResponseV1Schema,
          'endpoint data',
        );
        const nextStatus = readDashboardResponse(
          await statusResponse.json(),
          InstallationStatusV1Schema,
          'installation status',
        );
        if (!cancelled && !controller.signal.aborted) {
          setData(nextData);
          setStatus(nextStatus);
          setError(null);
        }
      } catch (cause) {
        if (!cancelled)
          setError(
            cause instanceof DOMException && cause.name === 'AbortError'
              ? 'endpoint data request timed out'
              : cause instanceof Error
                ? cause.message
                : 'unknown API error',
          );
      } finally {
        window.clearTimeout(activeTimeout);
        activeController = null;
        inFlight = false;
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    const stopPolling = pollWhileVisible(() => void load(), 10_000);
    return () => {
      cancelled = true;
      activeController?.abort();
      window.clearTimeout(activeTimeout);
      stopPolling();
    };
  }, [ownerToken, project.appId, project.environmentId, windowKey, enabled]);

  return { data, status, error, loading };
}

function useDashboardNavigation(): [
  DashboardView,
  (value: DashboardView, writeHistory?: boolean) => void,
] {
  const [view, setView] = useState<DashboardView>(viewFromHash);
  useEffect(() => {
    document.title = `${DASHBOARD_PAGES[view].title} — App Health`;
  }, [view]);
  useEffect(() => {
    const syncView = () => {
      const next = viewFromHash();
      if (location.hash && location.hash !== `#${next}`) history.replaceState(null, '', `#${next}`);
      setView(next);
    };
    syncView();
    window.addEventListener('hashchange', syncView);
    window.addEventListener('popstate', syncView);
    return () => {
      window.removeEventListener('hashchange', syncView);
      window.removeEventListener('popstate', syncView);
    };
  }, []);
  return [
    view,
    (value, writeHistory = true) => {
      setView(value);
      if (writeHistory && location.hash !== `#${value}`) history.pushState(null, '', `#${value}`);
    },
  ];
}

interface EndpointPanelProps {
  project: SavedProject;
  ownerToken: string;
  controller: ReturnType<typeof useEnvironmentCapabilities>;
  windowKey: Window;
  onWindowChange: (value: Window) => void;
  status: InstallationStatusV1 | null;
  error: string | null;
  loading: boolean;
  hasData: boolean;
  endpoints: EndpointAggregateV1[];
  sortKey: SortKey;
  sortDirection: SortDirection;
  onSort: (key: SortKey) => void;
  onManage: () => void;
}

function EndpointPanel(props: EndpointPanelProps): ReactElement {
  const {
    project,
    ownerToken,
    controller,
    windowKey,
    onWindowChange,
    status,
    error,
    loading,
    hasData,
    endpoints,
    sortKey,
    sortDirection,
    onSort,
    onManage,
  } = props;
  return (
    <CapabilityBoundary
      id="endpoints"
      project={project}
      ownerToken={ownerToken}
      controller={controller}
      onManage={onManage}
    >
      <div className="space-y-5">
        <TimeWindowControl value={windowKey} onChange={onWindowChange} />
        <EndpointHealth
          project={project}
          status={status}
          error={error}
          loading={loading}
          hasData={hasData}
          endpoints={endpoints}
          sortKey={sortKey}
          sortDirection={sortDirection}
          onSort={onSort}
        />
      </div>
    </CapabilityBoundary>
  );
}

interface DashboardContentProps {
  view: DashboardView;
  project: SavedProject;
  projects: SavedProject[];
  ownerToken: string;
  handlers: DashboardHandlers;
  capabilities: ReturnType<typeof useEnvironmentCapabilities>;
  windowKey: Window;
  setWindowKey: (value: Window) => void;
  status: InstallationStatusV1 | null;
  error: string | null;
  loading: boolean;
  hasEndpointData: boolean;
  endpoints: EndpointAggregateV1[];
  sortKey: SortKey;
  sortDirection: SortDirection;
  onSort: (key: SortKey) => void;
  onManage: () => void;
  onView: (value: DashboardView) => void;
}

function isBackendView(view: DashboardView): view is BackendView {
  return view === 'backend' || view === 'backend/logs' || view === 'backend/diagnostics';
}

function DashboardBackend(props: DashboardContentProps & { view: BackendView }): ReactElement {
  const { view, project, ownerToken, capabilities } = props;
  let content: ReactNode;

  if (view === 'backend')
    content = (
      <EndpointPanel
        project={project}
        ownerToken={ownerToken}
        controller={capabilities}
        windowKey={props.windowKey}
        onWindowChange={props.setWindowKey}
        status={props.status}
        error={props.error}
        loading={props.loading}
        hasData={props.hasEndpointData}
        endpoints={props.endpoints}
        sortKey={props.sortKey}
        sortDirection={props.sortDirection}
        onSort={props.onSort}
        onManage={props.onManage}
      />
    );
  else if (view === 'backend/logs' && !workspaceCanManage(workspaceScope().role))
    content = (
      <p className="rounded-lg border p-4 text-sm text-muted-foreground">
        Application logs require editor or owner access.
      </p>
    );
  else if (view === 'backend/logs')
    content = (
      <CapabilityBoundary
        id="logs"
        project={project}
        ownerToken={ownerToken}
        controller={capabilities}
        onManage={props.onManage}
      >
        <LogsView project={project} ownerToken={ownerToken} />
      </CapabilityBoundary>
    );
  else
    content = (
      <CapabilityBoundary
        id="endpoints"
        project={project}
        ownerToken={ownerToken}
        controller={capabilities}
        onManage={props.onManage}
      >
        <div className="space-y-5">
          <TimeWindowControl value={props.windowKey} onChange={props.setWindowKey} />
          <DataReceived project={project} ownerToken={ownerToken} windowKey={props.windowKey} />
        </div>
      </CapabilityBoundary>
    );

  return (
    <Tabs
      value={view}
      onValueChange={(value) => props.onView(value as BackendView)}
      className="gap-5"
    >
      <TabsList variant="line" aria-label="Backend sections" className="max-w-full overflow-x-auto">
        <TabsTrigger
          value="backend"
          className="group-data-[orientation=horizontal]/tabs:after:bottom-[-4px]"
          onClick={() => props.onView('backend')}
        >
          API monitoring
        </TabsTrigger>
        <TabsTrigger
          value="backend/logs"
          className="group-data-[orientation=horizontal]/tabs:after:bottom-[-4px]"
          onClick={() => props.onView('backend/logs')}
        >
          logs
        </TabsTrigger>
        <TabsTrigger
          value="backend/diagnostics"
          className="group-data-[orientation=horizontal]/tabs:after:bottom-[-4px]"
          onClick={() => props.onView('backend/diagnostics')}
        >
          diagnostics
        </TabsTrigger>
      </TabsList>
      <TabsContent value={view}>{content}</TabsContent>
    </Tabs>
  );
}

function DashboardContent(props: DashboardContentProps): ReactElement {
  const { view } = props;
  if (view === 'operations') return <OperationsView ownerToken={props.ownerToken} />;
  if (view === 'speed') return <SpeedView ownerToken={props.ownerToken} />;
  if (isBackendView(view)) return <DashboardBackend {...props} view={view} />;
  return view === 'analytics' || view === 'events' ? (
    <DashboardAnalytics {...props} />
  ) : (
    <DashboardManagement {...props} />
  );
}

function DashboardAnalytics(props: DashboardContentProps): ReactElement {
  const { view, project, projects, ownerToken, handlers, capabilities } = props;
  return (
    <CapabilityBoundary
      id="analytics"
      displayTitle={view === 'events' ? 'product events' : undefined}
      allowBeforeFirstReceipt={view === 'events'}
      project={project}
      ownerToken={ownerToken}
      controller={capabilities}
      onManage={props.onManage}
    >
      <AnalyticsView
        key={view}
        mode={view === 'events' ? 'events' : 'web'}
        onInstall={() => props.onView('analytics/setup')}
        project={project}
        projects={projects}
        ownerToken={ownerToken}
        onSelect={(selected) => {
          props.onView('analytics');
          handlers.onProjectChange(selected);
        }}
      />
    </CapabilityBoundary>
  );
}

function DashboardManagement(props: DashboardContentProps): ReactElement {
  const { view, project, projects, ownerToken, handlers, capabilities } = props;
  if (view === 'overview')
    return (
      <ProjectsView
        projects={projects}
        ownerToken={ownerToken}
        onOpen={(selected, focus = 'analytics', source, date) => {
          handlers.onProjectChange(selected);
          const url = new URL(location.href);
          url.searchParams.set('project', selected.appId);
          url.searchParams.set('environment', selected.environmentId);
          url.searchParams.delete('briefing_source');
          url.searchParams.delete('briefing_date');
          if (source)
            url.searchParams.set('briefing_source', source === 'No referrer' ? 'Unknown' : source);
          if (date && focus !== 'backend') url.searchParams.set('briefing_date', date);
          history.replaceState(null, '', url);
          props.onView(focus);
        }}
      />
    );
  if (view === 'analytics/setup')
    return <PublicKeysPanel project={project} ownerToken={ownerToken} installMode />;
  return (
    <ProjectSettings
      project={project}
      projects={projects}
      ownerToken={ownerToken}
      controller={capabilities}
      actions={{
        onEnvironmentCreated: handlers.onEnvironmentCreated,
        onOpen: (id) => props.onView(capabilityView(id)),
      }}
    />
  );
}

interface DashboardProps {
  project: SavedProject;
  projects: SavedProject[];
  ownerToken: string;
  handlers: DashboardHandlers;
  view: DashboardView;
  onView: (view: DashboardView) => void;
}
function Dashboard(props: DashboardProps): ReactElement {
  const { project, projects, ownerToken, handlers, view, onView: changeView } = props;
  const [windowKey, setWindowKey] = useState<Window>('15m');
  const [sortKey, setSortKey] = useState<SortKey>('health');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const capabilities = useEnvironmentCapabilities(project, ownerToken);
  const { data, status, error, loading } = useEndpointData(
    project,
    ownerToken,
    windowKey,
    view === 'backend',
  );

  const sorted = useMemo(
    () => sortEndpoints(data?.endpoints ?? [], sortKey, sortDirection),
    [data, sortKey, sortDirection],
  );

  function changeSort(next: SortKey): void {
    if (next === sortKey) setSortDirection((value) => (value === 'desc' ? 'asc' : 'desc'));
    else {
      setSortKey(next);
      setSortDirection('desc');
    }
  }

  return (
    <ProductShell
      view={view}
      eyebrow={DASHBOARD_PAGES[view].eyebrow}
      title={DASHBOARD_PAGES[view].title}
      description={DASHBOARD_PAGES[view].description}
      project={project}
      projects={projects}
      onView={changeView}
      onProject={handlers.onProjectChange}
      onAdd={handlers.onReset}
      onLock={handlers.onLock}
      accountSession={handlers.accountSession}
    >
      <AnalyticsCacheProvider key={ownerToken}>
        <DashboardContent
          view={view}
          project={project}
          projects={projects}
          ownerToken={ownerToken}
          handlers={handlers}
          capabilities={capabilities}
          windowKey={windowKey}
          setWindowKey={setWindowKey}
          status={status}
          error={error}
          loading={loading}
          hasEndpointData={data !== null}
          endpoints={sorted}
          sortKey={sortKey}
          sortDirection={sortDirection}
          onSort={changeSort}
          onManage={() => changeView('settings')}
          onView={changeView}
        />
      </AnalyticsCacheProvider>
    </ProductShell>
  );
}

function initialProject(): SavedProject | null {
  if (
    import.meta.env.DEV &&
    new URLSearchParams(window.location.search).get('demo') === 'populated'
  )
    return {
      appId: SEED_APP_ID,
      environmentId: SEED_ENV_ID,
      name: SEED_APP_NAME,
      environment: SEED_ENV_NAME,
    };
  return requestedProjectFromLocation() ? null : readProject();
}

interface ProjectSetupShellProps {
  projects: SavedProject[];
  accountSession: boolean;
  sessionError: string;
  selectionError: string;
  ownerToken: string;
  selectProject: (project: SavedProject) => void;
  lock: () => Promise<void>;
  handleCreated: (created: CreateAppResponseV1) => void;
}
function ProjectSetupShell(props: ProjectSetupShellProps): ReactElement {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2 px-4 sm:px-6">
          <ProductBrand />
          <nav className="ml-auto flex items-center gap-2" aria-label="Workspace">
            {props.projects.length > 0 ? (
              <Button variant="outline" onClick={() => props.selectProject(props.projects[0])}>
                back to projects
              </Button>
            ) : null}
            {props.accountSession ? (
              <Button variant="ghost" onClick={() => void props.lock()}>
                sign out
              </Button>
            ) : null}
            <ThemeToggle />
          </nav>
        </div>
      </header>
      {props.sessionError ? (
        <Alert variant="destructive" className="mx-auto mt-4 max-w-6xl">
          <AlertTriangle />
          <AlertTitle>account action failed</AlertTitle>
          <AlertDescription>{props.sessionError}</AlertDescription>
        </Alert>
      ) : null}
      {props.selectionError ? (
        <Alert variant="destructive" className="mx-auto mt-4 max-w-6xl">
          <AlertTriangle />
          <AlertTitle>project unavailable</AlertTitle>
          <AlertDescription>{props.selectionError}</AlertDescription>
        </Alert>
      ) : null}
      <div className="mx-auto max-w-6xl px-4 py-6">
        <WorkspacePanel ownerToken={props.ownerToken} />
        <div className="mt-4">
          <CatalogSync ownerToken={props.ownerToken} />
        </div>
      </div>
      {workspaceCanManage(workspaceScope().role) ? (
        <Setup ownerToken={props.ownerToken} onCreated={props.handleCreated} />
      ) : null}
    </div>
  );
}

async function requestSignOut(): Promise<void> {
  const response = await fetch('/v1/auth/sign-out', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (!response.ok) throw new Error('could not sign out. please try again.');
}

function WorkspaceLoading({
  error = '',
  onRetry,
}: {
  error?: string;
  onRetry?: () => void;
}): ReactElement {
  return (
    <div className="min-h-screen bg-background">
      <header className="flex h-16 items-center justify-between border-b px-6">
        <ProductBrand />
        <ThemeToggle />
      </header>
      <main
        className="mx-auto max-w-7xl p-6"
        aria-label={error ? 'Workspace unavailable' : 'Loading workspace project'}
        aria-busy={!error}
      >
        {error ? (
          <Alert variant="destructive" className="max-w-xl">
            <AlertTriangle />
            <AlertTitle>could not open the workspace</AlertTitle>
            <AlertDescription className="space-y-3">
              <p>{error}</p>
              <Button variant="outline" className="min-h-11" onClick={onRetry}>
                try again
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <DataTableSkeleton columns={endpointColumns} rows={3} />
        )}
      </main>
    </div>
  );
}

type WorkspaceUnlock = (token: string, listed: ListAppsResponseV1) => void;

function workspaceEntry(
  bootstrap: ReturnType<typeof useAccountBootstrap>,
  applied: boolean,
  onUnlock: WorkspaceUnlock,
): ReactElement {
  if (bootstrap.pending || bootstrap.error || (bootstrap.result?.listed && !applied))
    return <WorkspaceLoading error={bootstrap.error} onRetry={bootstrap.retry} />;
  return <OwnerUnlock onUnlock={onUnlock} googleEnabled={bootstrap.result?.google ?? false} />;
}

function SessionErrorNotice({ message }: { message: string }): ReactElement | null {
  return message ? (
    <Alert variant="destructive" className="fixed right-4 top-4 z-50 max-w-sm shadow-lg">
      <AlertTriangle />
      <AlertTitle>account action failed</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  ) : null;
}

function CatalogCommitNotice({
  count,
  dismissible = true,
}: {
  count?: number;
  dismissible?: boolean;
}) {
  const [dismissed, setDismissed] = useState(false);
  return count === undefined || dismissed ? null : (
    <div role="status" className="flex items-center gap-3 border-b bg-muted/30 px-4 py-3 text-sm">
      <span>
        Catalog synchronized. {count} active projects and their monitoring policy are committed.
      </span>
      {dismissible ? (
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto shrink-0"
          aria-label="Dismiss catalog confirmation"
          onClick={() => setDismissed(true)}
        >
          Dismiss
        </Button>
      ) : null}
    </div>
  );
}

type CatalogCommitState = {
  automatic?: boolean;
  confirmationCount?: number;
  count: number;
  pendingInventory: boolean;
  selection: SavedProject | null;
};

function catalogRecoverySelection(commit: CatalogCommitState | null, project: SavedProject | null) {
  return commit?.pendingInventory ? commit.selection : project;
}

type CatalogSyncDetail = Omit<CatalogSyncCommit, 'projectCount'> & { projectCount?: number };

function AppSession(): ReactElement {
  const [workspaceView, changeWorkspaceView] = useDashboardNavigation();
  const bootstrap = useAccountBootstrap();
  const bootstrapApplied = useRef(false);
  const [accountSession, setAccountSession] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const [ownerToken, setOwnerToken] = useState<string | null>(() =>
    import.meta.env.DEV ? '' : null,
  );
  const [project, setProject] = useState<SavedProject | null>(initialProject);
  const [requestedProject, setRequestedProject] = useState(requestedProjectFromLocation);
  const [strictRequestedProject, setStrictRequestedProject] = useState(
    () => requestedProjectFromLocation() !== null,
  );
  const [selectionError, setSelectionError] = useState('');
  const [inventoryError, setInventoryError] = useState('');
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [inventoryRetry, setInventoryRetry] = useState(0);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const catalogCommit = useRef<CatalogCommitState | null>(null);
  const [created, setCreated] = useState<CreateAppResponseV1 | null>(null);
  const [projects, setProjects] = useState<SavedProject[]>([]);
  const inventoryLoaded = useRef(false);
  const prefetchedInventory = useRef<{ token: string; available: SavedProject[] } | null>(null);
  useCatalogRevision(
    accountSession && ownerToken === '',
    new Set(projects.map((row) => row.appId)).size,
    inventoryLoaded.current,
  );

  useEffect(() => {
    function synchronized(event: Event) {
      const detail = (event as CustomEvent<CatalogSyncDetail>).detail;
      if (!detail || detail.epoch !== workspaceScope().epoch) return;
      const available = detail.listed ? availableProjects(detail.listed) : [];
      const count = detail.projectCount ?? detail.listed?.apps.length ?? 0;
      const confirmationCount = detail.automatic
        ? catalogCommit.current?.count === count
          ? catalogCommit.current.confirmationCount
          : undefined
        : count;
      catalogCommit.current = {
        confirmationCount,
        automatic: detail.automatic,
        count,
        pendingInventory: !detail.listed,
        selection: project,
      };
      prefetchedInventory.current = null;
      setProjects(available);
      inventoryLoaded.current = Boolean(detail.listed);
      setInventoryError(
        detail.listed || detail.automatic
          ? ''
          : 'The catalog is committed. Inventory refresh is unavailable; retry its refresh.',
      );
      const selected = authorizedProject(project, available);
      setProject(selected);
      if (selected) localStorage.setItem(projectStorageKey(), JSON.stringify(selected));
      else if (detail.listed) localStorage.removeItem(projectStorageKey());
      setCreated(null);
      setRequestedProject(null);
      setStrictRequestedProject(false);
      setSelectionError('');
      setCatalogRevision((revision) => revision + 1);
      setInventoryRetry((retry) => retry + 1);
      if (!detail.automatic) {
        const url = new URL(location.href);
        url.search = '';
        url.hash = '#overview';
        history.replaceState(null, '', url);
        changeWorkspaceView('overview', false);
      }
      refreshWorkspace();
    }
    window.addEventListener(CATALOG_SYNC_EVENT, synchronized);
    return () => window.removeEventListener(CATALOG_SYNC_EVENT, synchronized);
  }, [project, changeWorkspaceView]);

  useEffect(() => {
    if (ownerToken === null) return;
    const token = ownerToken;
    let cancelled = false;
    setInventoryLoading(true);
    setInventoryError('');
    async function readInventory(): Promise<SavedProject[]> {
      const prefetched = prefetchedInventory.current;
      if (prefetched?.token === token) {
        prefetchedInventory.current = null;
        return prefetched.available;
      }
      const response = await ownerFetch('/v1/apps', token);
      if (!response.ok) throw new Error(`Workspace returned ${response.status}`);
      return availableProjects((await response.json()) as ListAppsResponseV1);
    }
    async function load(): Promise<void> {
      const epoch = workspaceScope().epoch;
      try {
        const available = await readInventory();
        if (!inventoryReadCurrent(cancelled, epoch)) return;
        const selection = catalogRecoverySelection(catalogCommit.current, project);
        const completingCatalogRead = catalogCommit.current?.pendingInventory;
        if (catalogCommit.current) catalogCommit.current.pendingInventory = false;
        setProjects(available);
        setInventoryError('');
        inventoryLoaded.current = true;
        if (shouldKeepSetupView(project, strictRequestedProject, completingCatalogRead)) {
          setInventoryLoading(false);
          return;
        }
        const resolution = resolveInventorySelection(
          selection,
          requestedProject,
          strictRequestedProject,
          available,
        );
        if (resolution.unavailableTarget && requestedProject) {
          setProject(null);
          setSelectionError(projectUnavailableMessage(requestedProject));
          setInventoryLoading(false);
          return;
        }
        setSelectionError('');
        setInventoryLoading(false);
        const selected = resolution.selected;
        if (selected && selectionNeedsRefresh(project, selected)) {
          localStorage.setItem(projectStorageKey(), JSON.stringify(selected));
          setProject(selected);
          setCreated(null);
        }
      } catch {
        if (inventoryReadCurrent(cancelled, epoch)) {
          if (strictRequestedProject && !inventoryLoaded.current) setProject(null);
          setInventoryError('the workspace project list could not load. try again.');
          setInventoryLoading(false);
        }
      }
    }
    void load();
    const stopPolling = pollWhileVisible(() => void load(), 30_000);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [
    ownerToken,
    project?.appId,
    project?.environmentId,
    requestedProject,
    strictRequestedProject,
    inventoryRetry,
  ]);

  useEffect(() => {
    function syncLocation(): void {
      const next = requestedProjectFromLocation();
      setRequestedProject(next);
      setStrictRequestedProject(next !== null);
      if (next) {
        const selected = projects.find(
          (candidate) =>
            candidate.appId === next.appId && candidate.environmentId === next.environmentId,
        );
        if (selected) {
          setSelectionError('');
          setProject(selected);
        } else if (projects.length > 0) {
          setProject(null);
          setSelectionError(projectUnavailableMessage(next));
        }
      } else if (projects.length > 0) {
        setSelectionError('');
        setProject(authorizedProject(readProject(), projects));
      }
    }
    window.addEventListener('popstate', syncLocation);
    return () => window.removeEventListener('popstate', syncLocation);
  }, [projects]);

  useEffect(() => {
    const listed = bootstrap.result?.listed;
    if (!listed) return;
    bootstrapApplied.current = true;
    if (catalogCommit.current) {
      setAccountSession(true);
      return;
    }
    prefetchedInventory.current = { token: '', available: availableProjects(listed) };
    handleUnlock('', listed);
    setAccountSession(true);
  }, [bootstrap.result]);

  function selectProject(value: SavedProject, replaceHistory = false): void {
    localStorage.setItem(projectStorageKey(), JSON.stringify(value));
    setProject(value);
    setRequestedProject({ appId: value.appId, environmentId: value.environmentId });
    setStrictRequestedProject(false);
    setSelectionError('');
    const url = new URL(window.location.href);
    url.pathname = '/app';
    url.search = new URLSearchParams({
      project: value.appId,
      environment: value.environmentId,
    }).toString();
    if (!url.hash) url.hash = '#analytics';
    history[replaceHistory ? 'replaceState' : 'pushState'](
      null,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
    changeWorkspaceView(viewFromHash());
    setCreated(null);
  }

  function handleCreated(value: CreateAppResponseV1): void {
    const saved = {
      appId: value.app.id,
      environmentId: value.environment.id,
      name: value.app.name,
      environment: value.environment.name,
    };
    setProjects((available) => [
      ...available.filter((candidate) => candidate.environmentId !== saved.environmentId),
      saved,
    ]);
    selectProject(saved);
    setCreated(value);
  }

  function handleEnvironmentCreated(value: SavedProject): void {
    setProjects((available) => [
      ...available.filter((candidate) => candidate.environmentId !== value.environmentId),
      value,
    ]);
  }

  function handleUnlock(token: string, listed: ListAppsResponseV1): void {
    const available = availableProjects(listed);
    const selected =
      strictRequestedProject && requestedProject
        ? (available.find(
            (candidate) =>
              candidate.appId === requestedProject.appId &&
              candidate.environmentId === requestedProject.environmentId,
          ) ?? null)
        : authorizedProject(project, available);
    setProjects(available);
    if (selected) selectProject(selected, true);
    else if (strictRequestedProject && requestedProject) {
      setProject(null);
      setSelectionError(projectUnavailableMessage(requestedProject));
    } else reset(true, workspaceView);
    setOwnerToken(token);
  }

  function reset(replaceHistory = false, preserveView?: DashboardView): void {
    localStorage.removeItem(projectStorageKey());
    setCreated(null);
    setProject(null);
    setRequestedProject(null);
    setStrictRequestedProject(false);
    setSelectionError('');
    const url = new URL(window.location.href);
    url.pathname = '/app';
    url.search = '';
    url.hash = preserveView && location.hash ? `#${preserveView}` : '';
    history[replaceHistory ? 'replaceState' : 'pushState'](null, '', `${url.pathname}${url.hash}`);
    changeWorkspaceView(preserveView ?? 'analytics', false);
  }

  async function lock(): Promise<void> {
    setSessionError('');
    if (accountSession) {
      try {
        await requestSignOut();
        setAccountSession(false);
        reset();
        selectWorkspace('');
      } catch {
        setSessionError('could not sign out. please try again.');
        return;
      }
    }
    if (!accountSession) selectWorkspace('');
    if (accountSession || !import.meta.env.DEV) setOwnerToken(null);
    setProjects([]);
    setCreated(null);
  }

  if (ownerToken === null) return workspaceEntry(bootstrap, bootstrapApplied.current, handleUnlock);

  if (catalogCommit.current?.pendingInventory)
    return (
      <>
        <CatalogCommitNotice count={catalogCommit.current.confirmationCount} dismissible={false} />
        <WorkspaceLoading
          error={
            catalogCommit.current.automatic
              ? inventoryLoading
                ? ''
                : inventoryError
              : 'The catalog is committed. Inventory refresh is unavailable; retry its refresh.'
          }
          onRetry={() => setInventoryRetry((value) => value + 1)}
        />
      </>
    );

  if (created)
    return (
      <KeySetup
        created={created}
        onDone={() => {
          history.replaceState(null, '', '#settings');
          changeWorkspaceView('settings', false);
          setCreated(null);
        }}
      />
    );
  const emptyPortfolioView =
    workspaceView === 'overview' && !projects.length && !inventoryLoaded.current;
  if (
    !inventoryLoaded.current &&
    (strictRequestedProject || emptyPortfolioView) &&
    inventoryLoading
  )
    return <WorkspaceLoading />;
  if (!strictRequestedProject && emptyPortfolioView && inventoryError)
    return (
      <WorkspaceLoading
        error={inventoryError}
        onRetry={() => setInventoryRetry((value) => value + 1)}
      />
    );
  if (strictRequestedProject && !inventoryLoaded.current && inventoryError)
    return (
      <div className="mx-auto flex min-h-screen max-w-2xl items-center px-4">
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>project link unavailable</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>{inventoryError}</p>
            <Button variant="outline" onClick={() => setInventoryRetry((value) => value + 1)}>
              try again
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  if (!project && !strictRequestedProject && !selectionError && workspaceView === 'operations')
    return (
      <>
        <SessionErrorNotice message={sessionError} />
        <ProductShell
          view="operations"
          {...DASHBOARD_PAGES.operations}
          project={{ appId: '', environmentId: '', name: 'portfolio', environment: '' }}
          projects={import.meta.env.DEV ? [] : projects}
          onView={changeWorkspaceView}
          onProject={selectProject}
          onAdd={() => reset()}
          onLock={() => void lock()}
          accountSession={accountSession}
        >
          <OperationsView ownerToken={ownerToken} />
        </ProductShell>
      </>
    );

  if (!project)
    return (
      <ProjectSetupShell
        projects={projects}
        accountSession={accountSession}
        sessionError={sessionError}
        selectionError={selectionError}
        ownerToken={ownerToken}
        selectProject={selectProject}
        lock={lock}
        handleCreated={handleCreated}
      />
    );

  return (
    <>
      <SessionErrorNotice message={sessionError} />
      <CatalogCommitNotice key={catalogRevision} count={catalogCommit.current?.confirmationCount} />
      <Dashboard
        key={`${project.appId}/${project.environmentId}/${catalogRevision}`}
        view={workspaceView}
        onView={changeWorkspaceView}
        project={project}
        projects={projects}
        ownerToken={ownerToken}
        handlers={{
          onProjectChange: selectProject,
          onReset: reset,
          onLock: () => void lock(),
          accountSession,
          onEnvironmentCreated: handleEnvironmentCreated,
        }}
      />
    </>
  );
}

export function App(): ReactElement {
  const scope = useWorkspaceScope();
  return (
    <>
      <PendingInvitation />
      {scope.id ? (
        <div className="border-b bg-muted/30 px-4 py-2 text-xs">
          <button type="button" className="underline" onClick={() => selectWorkspace('')}>
            return to personal workspace
          </button>
        </div>
      ) : null}
      <AppSession key={scope.sessionEpoch} />
    </>
  );
}
