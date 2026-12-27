import { canonicalTimestamp } from './measurement-contract.mjs';
import { isCurrentPortfolioProject } from './domain-scope.mjs';

const day = 86_400_000;
const clean = value => typeof value === 'string' && value.trim() && value.length <= 180 && !/[\u0000-\u001f]/u.test(value);
const valid = row => row && clean(row.definition) && clean(row.source)
  && Number.isSafeInteger(row.count) && row.count > 0
  && canonicalTimestamp(row.start) && canonicalTimestamp(row.end) && canonicalTimestamp(row.checked)
  && Date.parse(row.end) - Date.parse(row.start) === 30 * day
  && Date.parse(row.checked) >= Date.parse(row.end)
  && Date.parse(row.checked) <= Date.now() + 300_000
  && Date.parse(row.checked) - Date.parse(row.end) <= day;

// Only carry explicitly measured lower bounds. Never derive a completion from
// the total number of events, or promote a proxy to qualified human activity.
export function workflowEvidence(row) {
  const core = row?.core;
  if (row?.tracking !== 'partial' || core?.qualified !== false
    || (Object.hasOwn(row, 'sampled') && row.sampled !== false)
    || !Array.isArray(row.evidence)
    || (row.events !== undefined && (!Array.isArray(row.events)
      || row.events.some(event => !event || event.precision === 'estimate')))
    || core.precision !== 'lower_bound' || core.coverage !== 'partial') return null;
  const result = {
    definition: core.definition, count: core.count, source: row.evidence?.[0]?.source,
    start: canonicalTimestamp(row.windowStart), end: canonicalTimestamp(row.windowEnd),
    checked: canonicalTimestamp(row.checkedAt),
  };
  if (!valid(result)) return null;
  if (core.lastUsedAt != null) {
    const last = canonicalTimestamp(core.lastUsedAt);
    if (!last || last < result.start || last >= result.end) return null;
  }
  return result;
}

// Independent of the audience refresh. Use the original window end for
// freshness, so reimporting old evidence cannot make it current again.
export function mergeWorkflows(previous, incoming) {
  const rows = { ...previous };
  for (const [id, row] of Object.entries(incoming ?? {})) {
    if (!valid(row)) continue;
    const old = rows[id];
    if (!valid(old) || row.end > old.end || (row.end === old.end && row.checked >= old.checked)) rows[id] = row;
  }
  return rows;
}

export function workflowObservations(projects, workflows) {
  return projects.filter(isCurrentPortfolioProject).flatMap(({ id }) => {
    const row = workflows?.[id];
    if (!valid(row)) return [];
    return [{
      projectId: id, id: 'monthly-workflow-receipts', source: 'usage', unit: 'events',
      label: row.definition, value: row.count, observedAt: row.end,
      window: row.start + ' to ' + row.end, status: 'available', qualification: 'proxy',
      context: { method: row.source, scope: 'Observed workflow receipts, partial coverage' },
      gap: row.source + '. Lower bound only. May include QA, automation or owner use. No unique user or retention inference.',
    }];
  });
}

// A reviewed measurement target can survive refreshes without ever supplying
// a count. Keep the date of the review separate from any later receipts.
function target(row) {
  if (!clean(row?.definition) || !clean(row?.scope) || !canonicalTimestamp(row?.checked)
      || Date.parse(row.checked) > Date.now() + 300_000) return null;
  return { definition: row.definition, scope: row.scope, checked: canonicalTimestamp(row.checked) };
}

export function mergeTargets(previous, incoming) {
  const result = Object.create(null);
  for (const source of [previous, incoming]) {
    for (const [id, row] of Object.entries(source ?? {})) {
      const value = target(row);
      if (value && (!result[id] || result[id].checked <= value.checked)) result[id] = value;
    }
  }
  return result;
}

export function targetObservations(projects, targets) {
  return projects.filter(isCurrentPortfolioProject).flatMap(({ id }) => {
    const row = target(targets?.[id]);
    return row ? [{ projectId: id, id: 'primary-action-target', source: 'usage',
      unit: 'events', label: row.definition, value: null, observedAt: row.checked,
      qualification: 'unknown', status: 'missing', gap: row.scope }] : [];
  });
}
