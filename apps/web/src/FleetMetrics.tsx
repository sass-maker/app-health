import {
  FleetMetricSummaryV1,
  FleetMetricReadSummaryV1,
  type FleetMetricSummary,
} from '@app-health/contracts';
import { useState, type FormEvent } from 'react';
import { Button } from '@saas-maker/ui/components/button';
import { hasFleetReadRevision, ownerFetch } from './lib/owner-fetch.js';
import {
  invalidateWorkspaceAuthorization,
  useWorkspaceScope,
  workspaceScope,
} from './lib/workspace-scope.js';

const route = '/v1/workspace/fleet-metrics';
const labels = {
  domain_rating: ['Domain rating', '/100'],
  desktop_psi_score: ['Desktop lab score', '/100'],
  desktop_lcp_ms: ['Desktop LCP', ' ms'],
  mobile_psi_score: ['Mobile lab score', '/100'],
  mobile_lcp_ms: ['Mobile LCP', ' ms'],
  search_clicks: ['Search clicks', ''],
  search_impressions: ['Search impressions', ''],
  search_average_position: ['Avg. search position', ''],
};
const day = (timestamp: number) => new Date(timestamp).toLocaleDateString();
const reportingDay = (timestamp: number) =>
  new Date(timestamp).toLocaleDateString(undefined, { timeZone: 'UTC' });

function parseUpload(source: string) {
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch {
    throw new Error('Select a valid App Health Fleet summary.');
  }
  const parsed = FleetMetricSummaryV1.safeParse(data);
  if (!parsed.success || parsed.data.projects.length === 0)
    throw new Error('Select a valid App Health Fleet summary.');
  return parsed.data;
}

export function FleetMetrics({ ownerToken }: { ownerToken: string }) {
  const scope = useWorkspaceScope();
  if (scope.role !== 'owner') return null;
  return (
    <FleetMetricsPanel
      key={`${scope.id}:${scope.epoch}:${scope.sessionEpoch}:${ownerToken}`}
      ownerToken={ownerToken}
    />
  );
}

function assertCloudMetricRevision(
  response: Response,
  snapshot: FleetMetricSummary | null,
  epoch: number,
) {
  if (snapshot?.source === 'fleet-cloud' && !hasFleetReadRevision(response)) {
    invalidateWorkspaceAuthorization(epoch);
    throw new Error('Production Fleet metrics authorization is unavailable.');
  }
}

function FleetMetricsPanel({ ownerToken }: { ownerToken: string }) {
  const [snapshot, setSnapshot] = useState<FleetMetricSummary | null>();
  const [opened, setOpened] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cloud, setCloud] = useState(false);

  async function read() {
    const epoch = workspaceScope().epoch;
    const response = await ownerFetch(route, ownerToken);
    if (response.status === 401 || response.status === 403) {
      setSnapshot(undefined);
      setFile(null);
      throw new Error('Fleet metrics authorization is unavailable.');
    }
    const result = (await response.json().catch(() => null)) as {
      snapshot?: unknown;
      source?: string;
      error?: string;
    };
    if (!response.ok) {
      if (result?.source === 'fleet-cloud') setCloud(true);
      throw new Error(result?.error ?? 'Could not load Fleet metrics.');
    }
    if (!result) throw new Error('Invalid Fleet metric response.');
    const parsed =
      result.snapshot === null ? null : FleetMetricReadSummaryV1.parse(result.snapshot);
    assertCloudMetricRevision(response, parsed, epoch);
    setCloud(parsed?.source === 'fleet-cloud');
    setSnapshot(parsed);
  }

  async function run(action: () => Promise<void>) {
    setPending(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (failure) {
      if (!(failure instanceof DOMException && failure.name === 'AbortError'))
        setError(failure instanceof Error ? failure.message : 'Fleet metrics are unavailable.');
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || cloud) return;
    if (file.size > 131_072) {
      setError('Select a Fleet metric summary under 128 KiB.');
      return;
    }
    const epoch = workspaceScope().epoch;
    void run(async () => {
      const source = await file.text();
      if (epoch !== workspaceScope().epoch) return;
      const response = await ownerFetch(route, ownerToken, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parseUpload(source)),
      });
      if (response.status === 401 || response.status === 403) {
        setSnapshot(undefined);
        setFile(null);
        throw new Error('Fleet metrics authorization is unavailable.');
      }
      if (!response.ok) {
        const problem = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(problem?.error ?? 'Could not import this Fleet metric summary.');
      }
      setNotice('Fleet metric summary imported.');
      await read();
    });
  }

  return (
    <section className="mb-5 rounded-lg border p-4" aria-labelledby="fleet-metrics-title">
      <h2 id="fleet-metrics-title" className="text-base font-medium">
        Fleet metrics
      </h2>
      {opened ? (
        <>
          <form onSubmit={submit} className="my-3 flex flex-wrap items-end gap-3">
            {!cloud && (
              <>
                <label className="grid gap-1 text-sm">
                  App Health Fleet summary
                  <input
                    type="file"
                    accept=".json,application/json"
                    onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                  />
                </label>
                <Button size="sm" type="submit" disabled={!file || pending}>
                  Import summary
                </Button>
              </>
            )}
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => void run(read)}
            >
              Refresh
            </Button>
          </form>
          {notice && (
            <p className="mb-2 text-sm" role="status">
              {notice}
            </p>
          )}
          {snapshot ? (
            <FleetMetricTable snapshot={snapshot} />
          ) : snapshot === null || pending ? (
            <p className="text-sm text-muted-foreground">
              {pending
                ? 'Reading Fleet metrics…'
                : cloud
                  ? 'Production Fleet metrics unavailable.'
                  : 'No Fleet metric summary has been imported.'}
            </p>
          ) : null}
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={() => {
            setOpened(true);
            void run(read);
          }}
        >
          Open Fleet metrics
        </Button>
      )}
      {error && (
        <p className="mt-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

type FleetObservation = FleetMetricSummary['projects'][number]['observations'][number];
const columns = Object.entries(labels) as [FleetObservation['metric'], [string, string]][];
const observationState = (observation: FleetObservation, now: number) =>
  observation.state === 'current' && observation.fresh_until < now ? 'stale' : observation.state;

function FleetMetricValue({
  observation,
  suffix,
  now,
}: {
  observation: FleetObservation;
  suffix: string;
  now: number;
}) {
  const state = observationState(observation, now);
  const date = observation.window
    ? `${reportingDay(observation.window.from)} – ${reportingDay(observation.window.to)}`
    : day(observation.observed_at);
  const value = observation.value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return (
    <span title={`${date} · ${state}`} className="tabular-nums">
      {value}
      {suffix}
      <span
        className={
          state === 'current' ? 'sr-only' : 'block text-xs capitalize text-muted-foreground'
        }
      >
        {' '}
        {state}
      </span>
      <span className="block whitespace-normal text-xs text-muted-foreground">{date}</span>
    </span>
  );
}

function FleetWorkspaceLink({ source }: { source: FleetMetricSummary['source'] }) {
  if (source !== 'fleet-cloud') return null;
  return (
    <a
      className="block text-sm font-medium text-primary underline underline-offset-4"
      href="https://app-health-fleet.sassmaker.com/readiness/"
      target="_blank"
      rel="noreferrer"
    >
      Open full Fleet workspace
    </a>
  );
}

function FleetMetricTable({ snapshot }: { snapshot: FleetMetricSummary }) {
  if (snapshot.projects.length === 0) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {snapshot.source === 'fleet-cloud'
            ? 'No qualified Fleet metric observations are available for the current catalog.'
            : 'The saved summary has no active projects.'}
        </p>
        <FleetWorkspaceLink source={snapshot.source} />
      </div>
    );
  }
  const now = Date.now();
  const count = snapshot.projects.reduce((sum, project) => sum + project.observations.length, 0);
  return (
    <div
      className="overflow-x-auto"
      role="region"
      aria-label="Fleet metric comparison"
      tabIndex={0}
    >
      <table className="w-full min-w-[720px] border-collapse text-left text-sm">
        <caption className="mb-2 text-left text-muted-foreground">
          {snapshot.projects.length} projects · {count} observations ·{' '}
          {snapshot.source === 'fleet-cloud' ? 'Production evidence from' : 'Local summary from'}{' '}
          {new Date(snapshot.generated_at).toLocaleString()}
          <FleetWorkspaceLink source={snapshot.source} />
        </caption>
        <thead>
          <tr className="border-b align-bottom">
            <th scope="col" className="p-2">
              Project
            </th>
            {columns.map(([metric, [label]]) => (
              <th key={metric} scope="col" className="p-2 text-right">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {snapshot.projects.map((project) => {
            const observations = new Map(project.observations.map((item) => [item.metric, item]));
            return (
              <tr key={project.catalog_id} className="border-b align-top">
                <th scope="row" className="whitespace-nowrap p-2 font-medium">
                  {project.catalog_id}
                </th>
                {columns.map(([metric, [, suffix]]) => {
                  const observation = observations.get(metric);
                  return (
                    <td key={metric} className="whitespace-nowrap p-2 text-right">
                      {observation ? (
                        <FleetMetricValue observation={observation} suffix={suffix} now={now} />
                      ) : (
                        <span aria-label="Unavailable" className="text-muted-foreground">
                          —
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
