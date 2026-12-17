import { FleetMetricSummaryV1, type FleetMetricSummary } from '@app-health/contracts';
import { useState, type FormEvent } from 'react';
import { Button } from '@saas-maker/ui/components/button';
import { ownerFetch } from './lib/owner-fetch.js';
import { useWorkspaceScope, workspaceScope } from './lib/workspace-scope.js';

const route = '/v1/workspace/fleet-metrics';
const labels = {
  domain_rating: ['Domain rating', '/100'],
  desktop_psi_score: ['Desktop PSI', '/100'],
  desktop_lcp_ms: ['Desktop LCP', ' ms'],
  mobile_psi_score: ['Mobile PSI', '/100'],
  mobile_lcp_ms: ['Mobile LCP', ' ms'],
  search_clicks: ['Search clicks', ''],
  search_impressions: ['Search impressions', ''],
  search_average_position: ['Average search position', ''],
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
  return <FleetMetricsPanel key={scope.sessionEpoch} ownerToken={ownerToken} />;
}

function FleetMetricsPanel({ ownerToken }: { ownerToken: string }) {
  const [snapshot, setSnapshot] = useState<FleetMetricSummary | null>();
  const [opened, setOpened] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function read() {
    setSnapshot(undefined);
    const response = await ownerFetch(route, ownerToken);
    if (!response.ok) throw new Error('Could not load Fleet metrics.');
    const result = (await response.json()) as { snapshot?: unknown };
    setSnapshot(result.snapshot === null ? null : FleetMetricSummaryV1.parse(result.snapshot));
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
    if (!file) return;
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
              {pending ? 'Reading Fleet metrics…' : 'No Fleet metric summary has been imported.'}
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

function FleetMetricTable({ snapshot }: { snapshot: FleetMetricSummary }) {
  if (snapshot.projects.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">The saved summary has no active projects.</p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <caption className="mb-2 text-left text-muted-foreground">
          Local summary from {day(snapshot.generated_at)}
        </caption>
        <thead>
          <tr className="border-b">
            <th scope="col" className="p-2">
              Project
            </th>
            <th scope="col" className="p-2">
              Metric
            </th>
            <th scope="col" className="p-2">
              Value
            </th>
            <th scope="col" className="p-2">
              Observation
            </th>
            <th scope="col" className="p-2">
              Status
            </th>
          </tr>
        </thead>
        <tbody>
          {snapshot.projects.flatMap((project) =>
            project.observations.map((observation) => {
              const [label, suffix] = labels[observation.metric];
              const state =
                observation.state === 'current' && observation.fresh_until < Date.now()
                  ? 'stale'
                  : observation.state;
              return (
                <tr key={`${project.catalog_id}:${observation.metric}`} className="border-b">
                  <td className="p-2">{project.catalog_id}</td>
                  <td className="p-2">{label}</td>
                  <td className="whitespace-nowrap p-2 tabular-nums">
                    {observation.value.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    {suffix}
                  </td>
                  <td className="p-2">
                    {observation.window
                      ? `${reportingDay(observation.window.from)} – ${reportingDay(observation.window.to)}`
                      : day(observation.observed_at)}
                  </td>
                  <td className="p-2">{state}</td>
                </tr>
              );
            }),
          )}
        </tbody>
      </table>
    </div>
  );
}
