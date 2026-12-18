const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A refresh still `running` this long after it started did not stall, it died:
 * the process that would have written the terminal receipt is gone. Without an
 * upper bound a dead run renders as `refreshing` forever, which reads healthier
 * than the `stale` it replaced. Matches the reporting-loop preflight budget.
 */
export const ABANDONED_RUN_MS = 6 * 60 * 60 * 1000;

export const ABANDONED_RUN_FAILURE = Object.freeze({
  code: 'REFRESH_ABANDONED',
  message: 'The refresh started and never reported a result; the run that owned it is gone.',
});

export const AI_COLLECTION_UNAVAILABLE = Object.freeze({
  code: 'AI_PROVIDER_CONNECTION_REQUIRED',
  message: 'No external AI assistant collector is configured. Import captured provider observations to refresh visibility; cached evidence is retained.',
});

export const EVIDENCE_POLICIES = Object.freeze({
  clarity: { maximumAgeMs: 3 * DAY_MS, cadence: 'every-3-days', provenance: 'provider' },
  drank: { maximumAgeMs: 7 * DAY_MS, cadence: 'weekly', provenance: 'provider' },
  psi: { maximumAgeMs: 7 * DAY_MS, cadence: 'weekly', provenance: 'provider' },
  usage: { maximumAgeMs: DAY_MS, cadence: 'daily', provenance: 'provider' },
  search: { maximumAgeMs: DAY_MS, cadence: 'daily', provenance: 'provider' },
  'sitemap-inventory':{maximumAgeMs:7*DAY_MS,cadence:'weekly',provenance:'public-probe'},
  // seo-audit and geo-observatory both probe public surfaces on a weekly cadence rather than
  // reading a provider API, so their provenance is the probe, not a vendor of record.
  seo: { maximumAgeMs: 7 * DAY_MS, cadence: 'weekly', provenance: 'public-probe' },
  geo: { maximumAgeMs: 7 * DAY_MS, cadence: 'weekly', provenance: 'search-probe' },
  ai: { maximumAgeMs: 7 * DAY_MS, cadence: 'weekly', provenance: 'provider' },
  campaigns: { maximumAgeMs: DAY_MS, cadence: 'on-start', provenance: 'public-probe' },
  skills: { maximumAgeMs: DAY_MS, cadence: 'on-start', provenance: 'provider' },
});

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function latestTimestamp(values) {
  return values
    .map(timestamp)
    .filter(Boolean)
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null;
}

export function refreshMetadataKey(family, { scope = 'portfolio', projectId = null } = {}) {
  const target = scope === 'project' ? projectId : 'portfolio';
  return `evidence-refresh:${family}:${target}`;
}

export function sanitizeRefreshReceipt(run) {
  const state = ['running', 'succeeded', 'failed', 'unavailable'].includes(run?.state)
    ? run.state
    : 'failed';
  const summary = String(run?.summary ?? '')
    .replace(/(?:\/Users|\/home|\/private|\/tmp)\/[^\s"'`<>]+/g, '[private path]')
    .slice(0, 800);
  return {
    schemaVersion: 'site-health.refresh-receipt.v1',
    source: String(run?.family ?? ''),
    scope: run?.scope === 'project' ? 'project' : 'portfolio',
    projectId: run?.scope === 'project' ? String(run?.projectId ?? '') : null,
    runId: String(run?.runId ?? ''),
    label: String(run?.label ?? '').slice(0, 120),
    state,
    lastAttemptAt: timestamp(run?.startedAt),
    lastSuccessAt: state === 'succeeded' ? timestamp(run?.finishedAt) : null,
    finishedAt: timestamp(run?.finishedAt),
    resultCount: Number.isInteger(run?.resultCount) ? run.resultCount : null,
    failure: ['failed', 'unavailable'].includes(state)
      ? { code: String(run?.code ?? (state === 'unavailable' ? 'SOURCE_UNAVAILABLE' : 'REFRESH_FAILED')), message: summary }
      : null,
  };
}

export function recordRefreshReceipt(store, run, {inheritSuccess=true}={}) {
  const key = refreshMetadataKey(run.family, run);
  const previous = store.getMetadata(key)?.value ?? null;
  const receipt = sanitizeRefreshReceipt(run);
  if (!receipt.lastSuccessAt) receipt.lastSuccessAt = latestTimestamp([inheritSuccess?previous?.lastSuccessAt:null,run?.lastSuccessAt]);
  return store.setMetadata(key, receipt, { now: receipt.finishedAt ?? receipt.lastAttemptAt });
}

export function readRefreshReceipt(store, family, target = {}) {
  const receipt = store.getMetadata(refreshMetadataKey(family, target))?.value ?? null;
  if (family === 'ai' && receipt?.failure?.code === 'AI_RECURRING_APPROVAL_REQUIRED') {
    return { ...receipt, failure: { ...AI_COLLECTION_UNAVAILABLE } };
  }
  return receipt;
}

export function refreshReceiptSchedule(receipt, intervalMs, now = Date.now(), { startup = false } = {}) {
  if (!receipt) return null;
  const abandoned = receipt.failure?.code === 'REFRESH_ABANDONED';
  if (startup && (receipt.state === 'running' || abandoned)) {
    return { key: [receipt.state, receipt.lastAttemptAt ?? '', receipt.finishedAt ?? ''].join('|'), at: now };
  }
  const timestampValue = receipt.state === 'running' || abandoned
    ? receipt.lastAttemptAt
    : (receipt.finishedAt ?? receipt.lastAttemptAt);
  const observedAt = Date.parse(timestampValue ?? '');
  const at = Number.isFinite(observedAt)
    ? (observedAt > now ? now : observedAt + intervalMs)
    : now;
  return {
    key: [receipt.state, receipt.lastAttemptAt ?? '', receipt.finishedAt ?? ''].join('|'),
    at,
  };
}

export function isRefreshReceiptWithinInterval(receipt, intervalMs, now = Date.now()) {
  if (receipt?.state !== 'succeeded') return false;
  const attemptedAt = Date.parse(receipt.lastAttemptAt ?? '');
  const age = now - attemptedAt;
  return Number.isFinite(attemptedAt) && age >= 0 && age < intervalMs;
}

export function isAbandonedRefreshReceipt(
  receipt,
  now = new Date().toISOString(),
  timeoutMs = ABANDONED_RUN_MS,
) {
  if (receipt?.state !== 'running' || receipt?.finishedAt) return false;
  const startedAt = Date.parse(receipt?.lastAttemptAt ?? '');
  return Number.isFinite(startedAt) && Date.parse(now) - startedAt > timeoutMs;
}

/**
 * Rewrite receipts that a dead run left behind as `failed`, so the store — not
 * only the rendered envelope — stops claiming a refresh is in flight.
 */
export function reconcileAbandonedRefreshReceipts(store, {
  now = new Date().toISOString(),
  timeoutMs = ABANDONED_RUN_MS,
  failure = ABANDONED_RUN_FAILURE,
} = {}) {
  const reconciled = [];
  for (const entry of store.listMetadata({ prefix: 'evidence-refresh:' })) {
    if (!isAbandonedRefreshReceipt(entry.value, now, timeoutMs)) continue;
    store.setMetadata(
      entry.key,
      { ...entry.value, state: 'failed', finishedAt: now, failure: { ...failure } },
      { now },
    );
    reconciled.push({
      key: entry.key,
      runId: entry.value.runId ?? null,
      startedAt: entry.value.lastAttemptAt ?? null,
    });
  }
  return reconciled;
}

export function buildEvidenceEnvelope({
  family,
  rows = [],
  receipt = null,
  latestPeriod = false,
  coverageObservedAt,
  now = new Date().toISOString(),
  abandonedRunMs = ABANDONED_RUN_MS,
}) {
  const policy = EVIDENCE_POLICIES[family];
  if (!policy) throw new Error(`unknown evidence family: ${family}`);
  const validRows = rows.filter(row => {
    if (typeof row?.observedAt !== 'string') return false;
    const observed = Date.parse(row.observedAt);
    const current = Date.parse(now);
    if (!Number.isFinite(observed) || !Number.isFinite(current) || observed > current + 5 * 60_000) return false;
    if (family !== 'drank') return true;
    const signal = row.signal;
    return ['fresh', 'stale'].includes(row.status)
      && typeof signal?.value === 'number' && Number.isFinite(signal.value) && signal.value >= 0 && signal.value <= 100
      && typeof signal.observedAt === 'string' && Date.parse(signal.observedAt) === observed;
  });
  const observedAt = latestTimestamp(validRows.map((row) => row.observedAt));
  const completeObservedAt=coverageObservedAt===undefined?observedAt:timestamp(coverageObservedAt);
  const lastSuccessAt = latestTimestamp([receipt?.lastSuccessAt, completeObservedAt]);
  const lastAttemptAt = timestamp(receipt?.lastAttemptAt);
  // A successful process can return cached data or no observations. Keep its
  // receipt for run history, but only measured evidence can advance freshness.
  const freshUntil = completeObservedAt
    ? new Date(Date.parse(completeObservedAt) + policy.maximumAgeMs).toISOString()
    : null;
  const expired = !freshUntil || Date.parse(completeObservedAt) > Date.parse(now) + 5 * 60_000 || Date.parse(now) > Date.parse(freshUntil);
  const abandoned = isAbandonedRefreshReceipt(receipt, now, abandonedRunMs);
  let state = expired ? 'stale' : 'fresh';
  if (receipt?.state === 'running' && !abandoned) state = 'refreshing';
  else if (
    (abandoned || ['failed', 'unavailable'].includes(receipt?.state))
    && lastAttemptAt
    && (!lastSuccessAt || Date.parse(lastAttemptAt) >= Date.parse(lastSuccessAt))
  ) state = abandoned ? 'failed' : receipt.state;
  else if (!lastSuccessAt) state = receipt?.state === 'unavailable' ? 'unavailable' : 'stale';
  const measuredPeriods = latestPeriod ? validRows.filter(row => row.period) : [];
  const period = latestPeriod
    ? measuredPeriods.toSorted((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt))[0]?.period ?? null
    : rows.find(row => row?.period)?.period ?? null;
  return {
    source: family,
    state,
    cadence: policy.cadence,
    provenance: rows.find((row) => row?.provenance)?.provenance ?? policy.provenance,
    observedAt,
    ...(coverageObservedAt!==undefined?{coverageObservedAt:completeObservedAt}:{}),
    period,
    ...(latestPeriod ? { mixedPeriods: new Set(measuredPeriods.map(row => JSON.stringify(row.period))).size > 1 } : {}),
    lastAttemptAt,
    lastSuccessAt,
    freshUntil,
    resultCount: validRows.length,
    invalidDateCount: rows.filter(row => row?.observedAt && !validRows.includes(row)).length,
    failure: ['failed', 'unavailable'].includes(state)
      ? (abandoned ? { ...ABANDONED_RUN_FAILURE } : receipt?.failure ?? null)
      : null,
  };
}

/**
 * Run `task` under a refresh receipt that always reaches a terminal state. A
 * collector that owns its own receipt records `failed` when it throws, instead
 * of leaving `running` behind for whichever process started it to clean up.
 */
export async function withRefreshReceipt(store, run, task, {
  now = () => new Date().toISOString(),
  signals = ['SIGINT', 'SIGTERM', 'SIGHUP'],
  onInterrupt = (signal) => process.exit(signal === 'SIGINT' ? 130 : 143),
  // How many surfaces the run actually landed. A portfolio receipt says nothing
  // about coverage on its own, so a six-target invocation would otherwise read
  // exactly like the full sweep the backend launches.
  summarize = () => ({}),
} = {}) {
  const base = { ...run, startedAt: run.startedAt ?? now(), finishedAt: null };
  let settled = false;
  const settle = (state, extra = {}) => {
    if (settled) return;
    settled = true;
    recordRefreshReceipt(store, { ...base, state, finishedAt: now(), ...extra });
  };
  // A collector that is signalled mid-run is the common way a receipt gets
  // stranded: the work stops and nothing writes the terminal state. Catchable
  // signals are handled here; SIGKILL is what the abandonment bound is for.
  const handlers = signals.map((signal) => {
    const handler = () => {
      settle('failed', {
        code: 'REFRESH_INTERRUPTED',
        summary: `${base.label} was stopped by ${signal} before it reported a result.`,
      });
      onInterrupt(signal);
    };
    process.once(signal, handler);
    return [signal, handler];
  });
  recordRefreshReceipt(store, { ...base, state: 'running', summary: `${base.label} is running.` });
  try {
    const result = await task();
    settle('succeeded', { summary: `${base.label} completed.`, ...summarize(result) });
    return result;
  } catch (error) {
    settle('failed', {
      code: error?.code ?? 'REFRESH_FAILED',
      summary: error?.message ?? `${base.label} failed.`,
    });
    throw error;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

export function evidenceRefreshDue(envelope, now = new Date().toISOString()) {
  if (!['stale', 'failed'].includes(envelope?.state)) return false;
  const attempted = Date.parse(envelope.lastAttemptAt ?? '');
  const policy = EVIDENCE_POLICIES[envelope.source];
  const retryMs = Math.min(6 * 60 * 60_000, Math.max(30 * 60_000, (policy?.maximumAgeMs ?? DAY_MS) / 4));
  return !Number.isFinite(attempted) || Date.parse(now) - attempted >= retryMs;
}
