const key = 'cloud:spend-analytics';
const day = 86_400_000;
const bound = ' WHERE timestamp >= $start AND timestamp <= $end GROUP BY day ORDER BY day ASC LIMIT 31';
const queries = {
  workers: 'SELECT toDate(timestamp) AS day, COUNT() AS requests, SUM(cpuTimeUs)/1000 AS cpuMs FROM events.workersInvocations' + bound,
  d1: 'SELECT toDate(timestamp) AS day, SUM(rowsRead) AS reads, SUM(rowsWritten) AS writes FROM events.d1BackendRequest' + bound,
};

// Workers Paid Standard and D1 on Workers Paid, USD before taxes/credits.
// https://developers.cloudflare.com/workers/platform/pricing/
// https://developers.cloudflare.com/d1/platform/pricing/
const million = 1_000_000;
const metrics = [
  { metric: 'workers.requests', unit: 'requests', limit: 10 * million, rate: 0.30 },
  { metric: 'workers.cpu', unit: 'ms', limit: 30 * million, rate: 0.02 },
  { metric: 'd1.rows.read', unit: 'rows', limit: 25_000 * million, rate: 0.001 },
  { metric: 'd1.rows.written', unit: 'rows', limit: 50 * million, rate: 1 },
];

function nonnegative(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/u.test(value))) throw Error('Invalid analytics total');
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > Number.MAX_SAFE_INTEGER) throw Error('Invalid analytics total');
  return number;
}

function monthStart(now) { return `${now.slice(0, 7)}-01T00:00:00.000Z`; }

async function query(binding, sql, params, fields) {
  const response = await binding.query({ query: sql, params });
  const count = Math.floor(Date.parse(params.end.slice(0,10)) / day - Date.parse(params.start) / day) + 1;
  // The open UTC day may not have emitted a row yet. Every completed day
  // must be present; otherwise we cannot tell an idle day from expired data.
  if (count < 1 || count > 31 || !Array.isArray(response?.data) || response.rows !== response.data.length
    || ![count-1,count].includes(response.rows)) throw Error('Incomplete daily analytics');
  return response.data.map((row,index) => {
    const date = new Date(Date.parse(params.start) + index * day).toISOString().slice(0,10);
    if (row?.day !== date) throw Error('Incomplete daily analytics');
    return { date, values: fields.map(field => nonnegative(row[field])) };
  });
}

function observation(now, through, values) {
  const quotas = metrics.map((metric, index) => ({ metric: metric.metric, unit: metric.unit, limit: metric.limit,
    used: values[index], percent: values[index] / metric.limit * 100 }));
  const estimatedCosts = metrics.map((metric, index) => ({ label: metric.metric,
    amountUsd: Math.max(0, values[index] - metric.limit) / million * metric.rate,
    basis: 'Estimated usage above standard Workers Paid allowance' }));
  return {
    provider: 'cloudflare', spendState: 'unknown', evidenceStatus: 'partial', confidence: 'medium',
    observedAt: now, period: { start: monthStart(now), end: through },
    costs: [], estimatedCosts: [{ label: 'Workers Paid base', amountUsd: 5, basis: 'Assumed standard Workers Paid monthly plan' }, ...estimatedCosts], quotas,
    evidenceGaps: ['Sampled Cloudflare SQL analytics can differ from billing counters. Estimates assume the $5 monthly Workers Paid subscription plus standard overage rates for Workers requests and CPU and D1 rows. Storage, Durable Objects, Vectorize, R2, other products, invoice fees, credits and taxes are unavailable.'],
  };
}

// Reserve the UTC day before the first async operation. Restarts, overlapping
// cron invocations, and repeated failures cannot amplify the two-query budget.
// The active production seed is the only writer identity.
export async function refreshHostedSpend({ binding, store, seedDigest, now, clock = () => now, authorized }) {
  if (typeof binding?.query !== 'function' || !authorized()) return false;
  const previous = store.getMetadata(key)?.value;
  const sameSeed = previous?.seedDigest === seedDigest;
  if (sameSeed && previous.attempt?.date >= now.slice(0, 10)) return false;
  const attempt = { date: now.slice(0, 10), startedAt: now, state: 'running' };
  const last = sameSeed ? previous.lastGood ?? null : null;
  const sameMonth = last?.period?.start === monthStart(now);
  // Requery the last partial day and every subsequent day. Older complete
  // dates are retained to prevent storage-retention limits shrinking totals.
  const retainedDays = sameMonth && Array.isArray(previous.daily) ? previous.daily : [];
  const reservation = { seedDigest, attempt, lastGood:last, daily:retainedDays,
    previousMonth: sameMonth ? previous.previousMonth ?? null : last ?? (sameSeed ? previous.previousMonth ?? null : null) };
  store.setMetadata(key, reservation);
  const previousDayStart = retainedDays.length ? Date.parse(retainedDays.at(-1).date) : null;
  const start = previousDayStart === null ? monthStart(now) : new Date(
    Date.parse(last.period.end) + 1 === previousDayStart + day ? previousDayStart + day : previousDayStart,
  ).toISOString();
  const params = { start, end: now };
  const stillOwned = () => {
    if (!authorized() || clock().slice(0,10) !== attempt.date) return false;
    const current = store.getMetadata(key)?.value;
    return current?.seedDigest === seedDigest && current.attempt?.startedAt === now;
  };
  let lastGood = reservation.lastGood, daily = retainedDays, state = 'unavailable';
  try {
    if (!stillOwned()) return false;
    const workers = await query(binding, queries.workers, params, ['requests', 'cpuMs']);
    if (!stillOwned()) return false;
    const d1 = await query(binding, queries.d1, params, ['reads', 'writes']);
    // Include the partial current date only when both sources returned it.
    const paired = workers.slice(0,Math.min(workers.length,d1.length));
    const nextDays = [...retainedDays.filter(row => row.date < start.slice(0,10)), ...paired.map((row,index) => ({ date:row.date, values:[...row.values,...d1[index].values] }))];
    if (!nextDays.length) throw Error('Current month analytics not yet available');
    const through = nextDays.at(-1).date === now.slice(0,10) ? now : new Date(Date.parse(now.slice(0,10))-1).toISOString();
    const totals = nextDays.reduce((sums,row) => sums.map((total,index) => nonnegative(total + row.values[index])), [0,0,0,0]);
    lastGood = observation(now, through, totals);
    daily = nextDays;
    state = 'succeeded';
  } catch { /* Preserve the last good result and expose failed refresh state. */ }
  if (!stillOwned()) return false;
  store.setMetadata(key, { ...reservation, attempt: { ...attempt, state }, lastGood, daily });
  return state === 'succeeded';
}

// The imported snapshot stays immutable. A new billing month never carries
// the old month's estimated subtotal forward as though it were current.
export function hostedSpendSnapshot({ store, baseline, seedDigest, now, bindingAvailable = true }) {
  if (!seedDigest) return baseline;
  const stored = store.getMetadata(key)?.value;
  const record = stored?.seedDigest === seedDigest ? stored : null;
  const lastGood = record?.lastGood;
  const currentMonth = lastGood?.period?.start === monthStart(now);
  const attempt = record?.attempt?.date?.slice(0,7) === now.slice(0,7) ? record.attempt : null;
  const recentRunning = attempt?.state === 'running' && attempt.date === now.slice(0,10) && Date.parse(now) - Date.parse(attempt.startedAt) < 15 * 60 * 1000;
  const failed = attempt?.state === 'unavailable' || attempt?.state === 'running' && !recentRunning;
  const refreshMessage = !bindingAvailable ? 'Cloudflare Analytics SQL binding is unavailable.'
    : !attempt ? 'Current UTC month analytics have not yet been collected.'
    : recentRunning ? 'Cloudflare analytics refresh is running.'
    : failed ? 'Latest Cloudflare analytics refresh did not complete successfully.'
    : 'Actual billing and additional charges have not been collected.';
  const cloudflare = currentMonth ? lastGood : {
    provider: 'cloudflare', spendState: 'unknown', evidenceStatus: 'unavailable', costs: [], estimatedCosts: [], quotas: [],
    evidenceGaps: ['No successful Cloudflare analytics collection for the current UTC month.', refreshMessage],
  };
  const otherProviders = (baseline.providers ?? []).filter(provider => provider.provider !== 'cloudflare').map(provider => ({
    provider: provider.provider, spendState: 'unknown', evidenceStatus: 'unavailable', costs: [], quotas: [],
    evidenceGaps: ['No recurring hosted billing evidence for this provider. Historical evidence is retained.'],
  }));
  const stale = currentMonth && (!bindingAvailable || failed || Date.parse(now) - Date.parse(lastGood.observedAt) > 36 * 60 * 60 * 1000);
  const effectiveAttempt = attempt?.state==='running'&&!recentRunning ? {...attempt,state:'unavailable'} : attempt;
  return {
    schemaVersion: 'site-health.spend-snapshot.v1', scope: 'portfolio', state: currentMonth && !stale ? 'partial' : attempt || !bindingAvailable ? 'unavailable' : 'not-collected',
    observedAt: currentMonth ? lastGood.observedAt : null, runId: attempt ? `hosted-spend:${attempt.startedAt}` : null,
    historicalObservedAt: baseline.observedAt ?? null, latestAttempt: effectiveAttempt,
    providers: [{ ...cloudflare, ...(stale ? { evidenceStatus: 'stale' } : {}) }, ...otherProviders],
    alert: { severity: 'warning', reasons: [
      { provider: 'cloudflare', detail: stale ? `Last good monthly analytics retained. ${refreshMessage}` : refreshMessage },
    ] },
  };
}
