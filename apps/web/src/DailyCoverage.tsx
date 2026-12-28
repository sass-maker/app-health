import { dailyPrimaryCoverage, type DailyEngagementReportV1 } from '@app-health/contracts';
import { Button } from '@saas-maker/ui/components/button';
import { useState } from 'react';

type Product = DailyEngagementReportV1['products'][number];

export function actionEvidence(p: Product) {
  const definition = dailyPrimaryCoverage(
    p.catalog_id,
    p.primary_action,
    p.primary_coverage?.total,
  );
  const count =
    definition?.status === 'observed' ? (definition.total ?? p.primary_action?.count) : null;
  return { definition, count: count ?? null };
}

const groups = [
  ['observed', 'Reported', 'bg-emerald-500'],
  ['unconfirmed', 'Awaiting evidence', 'bg-sky-500'],
  ['disconnected', 'Source missing', 'bg-amber-500'],
  ['private', 'Reach only', 'bg-violet-400'],
] as const;
type Group = (typeof groups)[number][0];

function category(product: Product) {
  const { definition } = actionEvidence(product);
  if (
    definition?.status === 'disconnected' &&
    ['Private on device', 'Private in browser', 'On device'].includes(definition.source)
  )
    return 'private';
  return definition?.status ?? 'disconnected';
}

function reach(p: Product) {
  const parts = [];
  if (p.native_sessions !== null)
    parts.push(p.native_sessions.toLocaleString() + ' native sessions');
  if (p.browser_visitors !== null) parts.push(p.browser_visitors.toLocaleString() + ' browsers');
  if (p.api_activity !== null) parts.push(p.api_activity.toLocaleString() + ' API requests');
  return parts.join(' · ') || 'No reach data';
}

function EvidenceRow({ product }: { product: Product }) {
  const { definition, count } = actionEvidence(product);
  return (
    <li className="grid min-w-0 gap-1 py-3 text-xs sm:grid-cols-[1fr_2fr_1.4fr] sm:items-baseline sm:gap-4">
      <span className="break-words font-medium">{product.name}</span>
      <span>
        {count !== null && <strong className="mr-2 tabular-nums">{count.toLocaleString()}</strong>}
        {definition?.metric ?? 'No definition'}
        <span className="block mt-1 text-muted-foreground">
          {definition?.source ?? 'Unconfigured'}
        </span>
      </span>
      <span className="text-muted-foreground sm:text-right tabular-nums">{reach(product)}</span>
    </li>
  );
}

export function DailyCoverage({ products }: { products: Product[] }) {
  const [selected, setSelected] = useState<Group | null>(null);
  const buckets = groups.map(([id, label, color]) => ({
    id,
    label,
    color,
    rows: products.filter((p) => category(p) === id),
  }));
  const total = buckets.reduce((sum, b) => sum + b.rows.length, 0);
  if (!total) return null;
  const current = buckets.find((b) => b.id === selected);
  return (
    <section aria-label="Daily action coverage" className="border-y py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium tracking-tight">Action coverage</h3>
        <p className="text-xs text-muted-foreground tabular-nums">
          {buckets[0].rows.length} of {total} products reported
          {products.length > total && ` · ${products.length - total} deferred`}
        </p>
      </div>
      <div aria-hidden="true" className="mt-3 flex h-2 gap-0.5 overflow-hidden rounded-sm">
        {buckets
          .filter((b) => b.rows.length)
          .map((b) => (
            <div
              key={b.id}
              style={{ flex: b.rows.length }}
              className={b.color + (current && b !== current ? ' opacity-30' : '')}
            />
          ))}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-1 lg:flex lg:flex-wrap lg:gap-4">
        {buckets.map((b) => (
          <Button
            key={b.id}
            type="button"
            variant={current === b ? 'secondary' : 'ghost'}
            disabled={!b.rows.length}
            aria-pressed={current === b}
            onClick={() => setSelected(current === b ? null : b.id)}
            className="h-auto min-h-11 justify-start gap-2 whitespace-normal px-1.5 text-left text-xs disabled:opacity-75"
          >
            <span className={b.color + ' size-2 shrink-0 rounded-full'} />
            <span className="tabular-nums font-semibold">{b.rows.length}</span>
            {b.label}
          </Button>
        ))}
      </div>
      {current ? (
        <div className="border-t pt-3">
          <p className="text-xs leading-5 text-muted-foreground">
            {current.id === 'private'
              ? 'Completions stay private. Reach is shown separately.'
              : 'Activity can include owner use. Reach and requests do not prove completion.'}
          </p>
          <ul
            aria-label={current.label + ' products'}
            className="mt-2 max-h-[55vh] overflow-y-auto divide-y pr-2"
          >
            {current.rows.map((p) => (
              <EvidenceRow key={p.app_id} product={p} />
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Select a group to inspect its products. Missing evidence leaves usage unknown.
        </p>
      )}
    </section>
  );
}
