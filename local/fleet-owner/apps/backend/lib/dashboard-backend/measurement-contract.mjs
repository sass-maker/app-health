import { EVIDENCE_POLICIES } from './evidence-freshness.mjs';

const DAY = 86_400_000;
export const CLOCK_TOLERANCE_MS = 5 * 60_000;
export const FLEET_SOCIAL_USAGE_PROVIDER = 'Fleet Social production aggregate ledger';
export const FLEET_MAIL_USAGE_PROVIDER = 'Fleet Mail production owner workflow aggregate';
export const DADDYRAD_USAGE_PROVIDER = 'App Health production native foreground sessions';
export const CLOUD_USAGE_SOURCES = Object.freeze({
  'fleet-social': 'fleet-social.aggregate-ledger',
  'domain-inbox': 'domain-inbox.owner-workflows',
  'daddyrad': 'daddyrad.native-sessions',
});
export const INTERNAL_USAGE_SOURCES = Object.freeze({
  'site-health': 'site-health.local-interactions',
  'fleet-social': 'fleet-social.aggregate-ledger',
  'agent-inbox': 'Agent Inbox local counter',
  'domain-inbox': 'domain-inbox.local-workflows',
});
const families = { ...Object.fromEntries([...Object.values(INTERNAL_USAGE_SOURCES), ...Object.values(CLOUD_USAGE_SOURCES)].map(source => [source, 'usage'])), domains: 'drank', performance: 'psi', 'psi-swarm.mobile': 'psi', seoAudit: 'seo', indexCoverage: 'seo', geoAwareness: 'geo', aiAwareness: 'ai', 'free-ai.api-model': 'ai', 'app-health.browser-report': 'usage', 'app-health.provider-revenue': 'usage' };

export function observationFreshness(observedAt, now, maximumAgeMs) {
  const time = Date.parse(observedAt ?? '');
  const current = typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(time) || !Number.isFinite(current) || time > current + CLOCK_TOLERANCE_MS) return 'invalid';
  return current - time > maximumAgeMs ? 'stale' : 'current';
}

// A valid source reading and a qualified business outcome are independent.
// Retain historical numbers, but never rank them as current measurements.
export function qualifyObservation(row, now = new Date().toISOString()) {
  const policy = EVIDENCE_POLICIES[families[row.source] ?? row.source] ?? EVIDENCE_POLICIES.ai;
  const numeric = typeof row.value === 'number' && Number.isFinite(row.value);
  const negativeAllowed = row.source === 'app-health.provider-revenue';
  const countUnit = ['browsers', 'sessions', 'devices', 'users', 'checks', 'clicks', 'impressions', 'events'].includes(row.unit);
  const invalidValue = row.value != null && ((countUnit && !Number.isSafeInteger(row.value)) || (row.unit === 'position' && row.value < 1) || (!numeric || (!negativeAllowed && row.value < 0) || (['%', '/100', 'DR /100'].includes(row.unit) && row.value > 100)));
  let state = row.qualification === 'exempt' ? 'exempt'
    : row.status === 'retained' ? 'retained'
    : row.status === 'invalid' || invalidValue ? 'invalid'
    : !numeric ? 'missing'
    : observationFreshness(row.observedAt, now, policy.maximumAgeMs);
  if (['failed', 'unavailable', 'unmapped'].includes(row.status) && numeric) state = 'retained';
  if (row.status === 'stale' && state === 'current') state = 'stale';
  const reason = state === 'invalid' ? 'Invalid value, missing/invalid observation date, or future timestamp; excluded from current measurement.'
    : state === 'stale' ? `Past the ${policy.cadence} evidence limit; historical reading only.`
    : state === 'retained' ? (row.source==='geoAwareness'&&row.context?.policyScope==='historical-policy'?'Previous root search policy; historical evidence only.':'Latest refresh unavailable; historical evidence only.') : null;
  const observedMs = Date.parse(row.observedAt ?? '');
  const freshUntilMs = numeric && Number.isFinite(observedMs) ? observedMs + policy.maximumAgeMs : Number.NaN;
  const freshUntil = Number.isFinite(freshUntilMs) && Number.isFinite(new Date(freshUntilMs).getTime())
    ? new Date(freshUntilMs).toISOString() : null;
  return { ...row, value: invalidValue ? null : row.value ?? null,
    qualification: ['current', 'exempt'].includes(state) ? row.qualification : 'unknown',
    measurement: { state, cadence: policy.cadence, maximumAgeDays: policy.maximumAgeMs / DAY,
      freshUntil },
    gap: [reason, row.gap].filter(Boolean).join(' ') };
}

export function canonicalTimestamp(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, offsetHour = '00', offsetMinute = '00'] = match;
  const calendar = new Date(0);
  calendar.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  calendar.setUTCHours(0, 0, 0, 0);
  if (calendar.getUTCFullYear() !== Number(year) || calendar.getUTCMonth() !== Number(month) - 1
    || calendar.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59
    || Number(second) > 59 || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : null;
}

export function selectDomainRatingSamples(samples = [], now = new Date().toISOString()) {
  return samples.map((sample) => {
    const observedAt = canonicalTimestamp(sample?.observedAt);
    if (!observedAt) return null;
    const qualified = qualifyObservation({ source: 'domains', unit: 'DR /100', value: sample?.value, observedAt }, now);
    if (!['current', 'stale'].includes(qualified.measurement.state) || qualified.value === null) return null;
    return { observedAt, value: qualified.value, state: qualified.measurement.state };
  }).filter(Boolean).sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
}

export function measurementCoverage(observations) {
  return Object.fromEntries(['current', 'stale', 'missing', 'invalid', 'retained', 'exempt'].map(state => [state, observations.filter(row => row.measurement?.state === state).length]));
}

export function measurementContextText(row) {
  const c = row.context ?? {};
  return [row.measurement?.state, c.scope, c.method, c.preset,
    c.samples != null ? `n=${c.samples}` : null,
    c.completed != null ? `${c.completed}/${c.configured ?? '?'} completed` : null,
    c.unavailable != null ? `${c.unavailable} unavailable/failed` : null,
    c.numerator != null && c.denominator != null ? `${c.numerator}/${c.denominator} ${c.cohort ?? ''}`.trim() : null,
    c.sampled === true ? 'Sampled estimate; zero is not verified inactivity' : null,
    c.intent, c.models, c.detail].filter(Boolean).join(' · ');
}
