import { dailyPrimaryActions as actions } from '@app-health/contracts';

interface ActionReport {
  from: number;
  to: number;
  sampled: boolean;
  source: string;
  events: readonly { name: string; count: number; last_seen: number }[];
}

export function observedAction(id: string, report: ActionReport) {
  const mapping = actions.get(id);
  if (!mapping || report.sampled || report.source !== 'analytics-engine') return null;
  const matches = report.events.filter((row) => row.name === mapping[0]);
  const row = matches[0];
  if (
    matches.length !== 1 ||
    !row ||
    !Number.isSafeInteger(row.count) ||
    row.count <= 0 ||
    !Number.isSafeInteger(row.last_seen) ||
    row.last_seen < report.from ||
    row.last_seen >= report.to
  )
    return null;

  // This is a receipt count only. A successful receipt cannot distinguish
  // owner, automated and organic use or prove complete collection.
  return {
    count: row.count,
    definition: mapping[1]!,
    lastUsedAt: new Date(row.last_seen).toISOString(),
    qualified: false as const,
    precision: 'lower_bound' as const,
    coverage: 'partial' as const,
  };
}
