import { isCurrentPortfolioProject } from './domain-scope.mjs';
import { canonicalTimestamp, CLOUD_USAGE_SOURCES, FLEET_SOCIAL_USAGE_PROVIDER } from './measurement-contract.mjs';

const day = 86_400_000;
const surfaces = new Map([
  ['linkedin-insights', 'Homepage'],
  ['high-signal', 'Homepage and daily briefing entry'],
]);

function validWindow(start, end) {
  return canonicalTimestamp(start) && canonicalTimestamp(end)
    && Date.parse(end) - Date.parse(start) === 30 * day
    && Date.parse(end) <= Date.now() + 300_000;
}

// Owner-only, pre-reconciled dashboard aggregates. Never ingest request logs.
function validTraffic(id, row) {
  return surfaces.has(id) && row?.source === 'cloudflare.zone-analytics'
    && row.projectId === id && row.scope === 'entry-get-200-excluding-listed-bots'
    && validWindow(row.start, row.end)
    && Number.isSafeInteger(row.visits) && row.visits > 0
    && Number.isSafeInteger(row.requests) && row.requests >= row.visits
    && (row.grants == null || (id === 'high-signal' && Number.isSafeInteger(row.grants) && row.grants >= 0));
}

export function mergeEntryTraffic(previous, incoming) {
  const result = {};
  for (const id of surfaces.keys()) {
    for (const row of [previous?.[id], incoming?.[id]]) {
      if (!validTraffic(id, row) || Date.parse(result[id]?.end) > Date.parse(row.end)) continue;
      const { source, projectId, scope, start, end, requests, visits, grants } = row;
      result[id] = { source, projectId, scope, start, end, requests, visits, ...(grants ? { grants } : {}) };
    }
  }
  return result;
}

export function activityObservations(projects, snapshot) {
  const readings = [];
  for (const { id } of projects.filter(isCurrentPortfolioProject)) {
    const base = { projectId: id, id: 'monthly-activity-proxy', source: 'usage', qualification: 'proxy', status: 'available' };
    const traffic = snapshot?.entryTraffic?.[id];
    if (validTraffic(id, traffic)) {
      const window = traffic.start + ' to ' + traffic.end;
      const reading = { ...base, observedAt: traffic.end, window };
      readings.push({ ...reading, label: surfaces.get(id) + ' visits', value: traffic.visits, unit: 'estimated visits',
        gap: 'Cloudflare zone analytics. Successful entry GETs excluding listed bot categories. Probes and other automation may remain. No unique visitor or completion inference.' });
      if (traffic.grants) readings.push({ ...reading, id: 'archive-access-responses', label: 'Successful archive access responses',
        value: traffic.grants, unit: 'estimated responses',
        gap: 'Cloudflare POST /api/history/access HTTP 200, including repeat and automated requests. Does not establish an article read.' });
    }
    // The validated empty ledger proves a row count only. The account and
    // action metrics in the original record must both remain unknown.
    const ledger = snapshot?.records?.[id];
    if (id !== 'fleet-social' || ledger?.source !== CLOUD_USAGE_SOURCES[id]
      || ledger.providerSource !== FLEET_SOCIAL_USAGE_PROVIDER || ledger.status !== 'empty'
      || typeof ledger.window !== 'string' || (Object.hasOwn(ledger, 'sampled') && ledger.sampled !== false)
      || ledger.count !== null || ledger.actionEvents !== null || ledger.unit !== 'users') continue;
    const bounds = ledger.window.split(' to ');
    if (bounds.length !== 2 || bounds[1] !== ledger.observedAt || !validWindow(...bounds)) continue;
    readings.push({ ...base, label: 'Fleet Social workflow ledger', value: 0, unit: 'retained rows',
      observedAt: ledger.observedAt, window: ledger.window,
      gap: 'No retained session, draft or approved publication records in this window. User count and actual usage remain unknown.' });
  }
  return readings;
}
