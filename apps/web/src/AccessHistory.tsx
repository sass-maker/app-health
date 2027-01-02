import { useEffect, useState } from 'react';
import { Button } from '@saas-maker/ui/components/button';
import { ownerFetch } from './lib/owner-fetch.js';

type Entry = {
  sequence: number;
  occurred_at: number;
  channel: string;
  authority: string;
  actor: string;
  operation: string;
  outcome: string;
  app_id: string | null;
  environment_id: string | null;
  previous_state: string | null;
  next_state: string | null;
};

export function AccessHistory({
  actors = [],
}: {
  actors?: { audit_ref?: string; name: string }[];
}) {
  const labels = new Map(actors.map((actor) => [actor.audit_ref, actor.name]));
  const [page, setPage] = useState<{ events: Entry[]; more: boolean }>();
  const [state, setState] = useState<'idle' | 'loading' | 'error' | 'ready'>('idle');
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    if (state !== 'loading') return;
    const controller = new AbortController();
    void ownerFetch('/v1/workspace/audit', '', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!Array.isArray(data?.events)) throw Error();
        if (!controller.signal.aborted) {
          setPage(data);
          setState('ready');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('error');
      });
    return () => controller.abort();
  }, [state]);
  const rows = page?.events.filter((row) => !denied || row.outcome === 'denied') ?? [];
  return (
    <section className="space-y-3 rounded-lg border p-4" aria-label="Access history">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">access history</h3>
        <Button
          variant="outline"
          size="sm"
          disabled={state === 'loading'}
          onClick={() => {
            setPage(undefined);
            setState('loading');
          }}
        >
          {state === 'idle' ? 'view history' : state === 'loading' ? 'loading…' : 'refresh'}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Workspace token requests, MCP calls and access changes from the last 30 days. Up to 2,000
        requests per day. Actor references are workspace-specific.
      </p>
      {state === 'error' ? (
        <p role="alert" className="text-xs text-destructive">
          History unavailable. Refresh to try again.
        </p>
      ) : null}
      {page ? (
        <>
          <div className="flex flex-wrap justify-between gap-2 text-xs">
            <span>{page.more ? 'Latest 100 events' : page.events.length + ' events'}</span>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={denied}
                onChange={(e) => setDenied(e.target.checked)}
              />
              Denied only
            </label>
          </div>
          <div className="max-h-80 divide-y overflow-auto text-xs">
            {rows.length ? (
              rows.map((row) => (
                <div key={row.sequence} className="space-y-1 py-3 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-baseline justify-between gap-1">
                    <strong className="font-medium">
                      {row.operation.replaceAll('_', ' ').replaceAll('.', ' · ')}
                    </strong>
                    <span
                      className={
                        row.outcome === 'allowed' ? 'text-muted-foreground' : 'text-destructive'
                      }
                    >
                      {row.outcome}
                    </span>
                  </div>
                  {row.previous_state || row.next_state ? (
                    <div>
                      {row.previous_state ?? 'none'} → {row.next_state ?? 'removed'}
                    </div>
                  ) : null}
                  <div className="text-muted-foreground">
                    {new Date(row.occurred_at).toLocaleString()} · {row.channel.toUpperCase()} ·{' '}
                    {row.authority} · {labels.get(row.actor) ? labels.get(row.actor) + ' · ' : ''}
                    {row.actor}
                  </div>
                  {row.app_id ? (
                    <div className="text-muted-foreground">
                      {row.app_id} / {row.environment_id}
                    </div>
                  ) : null}
                </div>
              ))
            ) : (
              <p className="py-2 text-muted-foreground">
                {denied ? 'No denials in these events.' : 'No events recorded in this period.'}
              </p>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
