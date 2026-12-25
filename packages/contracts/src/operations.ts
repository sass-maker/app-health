type OperationsHealth =
  'healthy' | 'failing' | 'degraded' | 'unknown' | 'running' | 'attention' | 'unavailable';
type OperationsFreshness = 'current' | 'stale' | 'missing';
type LocalCiStatus = 'passed' | 'failed' | 'stale' | 'unverified';
interface LocalCiQualification {
  checkedAt: string;
  status: LocalCiStatus;
}
export type LocalRuntimeObservation = {
  checkedAt: string;
  status: 'passed' | 'failed' | 'stale' | 'unverified';
};
export function runtimeObservationCurrent(
  observation: LocalRuntimeObservation,
  now: number,
  maximumAgeMs: number,
): LocalRuntimeObservation {
  const checkedAt = Date.parse(observation.checkedAt);
  return {
    ...observation,
    status:
      now - checkedAt > maximumAgeMs || checkedAt > now + 60_000 ? 'stale' : observation.status,
  };
}
export function localMcpSummary(
  qualification: LocalCiQualification | undefined,
  now: number,
  maximumAgeMs: number,
  runtime?: LocalRuntimeObservation,
): string {
  const prefix = runtime
    ? `Device-local adapter · owner device check ${runtimeObservationCurrent(runtime, now, maximumAgeMs).status}. Checked ${runtime.checkedAt}.`
    : 'Device-local adapter · runtime unmeasured.';
  if (!qualification) return `${prefix} CI fixture qualification has not been collected.`;
  const checkedAt = Date.parse(qualification.checkedAt);
  const status =
    now - checkedAt > maximumAgeMs || checkedAt > now + 60_000 ? 'stale' : qualification.status;
  const verdict = {
    passed: 'passed at observed main revision',
    failed: 'failed at observed main revision',
    stale: 'stale or from a different revision',
    unverified: 'unverified',
  }[status];
  return `${prefix} CI fixture qualification: ${verdict}. Checked ${qualification.checkedAt}.`;
}
export function localMcpLimitations(feedId: string, runtime?: LocalRuntimeObservation): string {
  const ci = 'CI qualifies the adapter source and fixture execution.';
  if (!runtime) return `${ci} Actual device-local runtime is unmeasured.`;
  const status = {
    passed: 'A bounded read-only owner device MCP check passed.',
    failed: 'A bounded read-only owner device MCP check failed.',
    stale: 'The owner device check expired. Current runtime is unmeasured.',
    unverified: 'The owner device check could not verify runtime.',
  }[runtime.status];
  const scopes: Record<string, string> = {
    'mcp:local:knowledge-base':
      ' Only offline projection is tested. Authenticated searches remain unverified.',
    'mcp:local:domain-inbox':
      ' Only initialization and tool discovery were checked. No authenticated mail operations were attempted.',
    'mcp:local:techdata':
      ' Only the session trace export is checked. Catalogue access remains unverified.',
    'mcp:local:anchor':
      ' The check uses an isolated empty store. Personal store access remains unverified.',
    'mcp:local:rolepatch':
      ' The local adapter checks public keyword matching with fixed synthetic text.',
    'mcp:local:codevetter':
      ' The check exercises the installed CodeVetter protocol with an empty test ledger.',
    'mcp:local:fleet-social':
      ' The check exercises the installed Mashup protocol with empty test state.',
    'mcp:local:daddyrad': ' The check exercises the read-only DaddyRad adapter.',
  };
  return `${ci} ${status}${scopes[feedId] ?? ''} Other device runtime remains unmeasured.`;
}
interface OperationsProject {
  id: string;
  name: string;
  audience: 'public' | 'internal';
  kind: string;
}
interface OperationsFamily {
  id: string;
  name: string;
  producer: string;
  collector: string;
  connected: boolean;
  limitations: string;
}
export interface OperationsFeed {
  id: string;
  familyId: string;
  name: string;
  projectIds: string[];
  producer: string;
  collector: string;
  collectedAt: string | null;
  observedAt: string | null;
  freshness: OperationsFreshness;
  health: OperationsHealth;
  summary: string;
  limitations: string;
  evidenceUrl?: string;
  maximumAgeMs?: number;
  localQualification?: LocalCiQualification;
  localRuntime?: LocalRuntimeObservation;
  qualifiedEmptyUsage?: true;
  usageNotApplicable?: true;
  telemetryNotApplicable?: true;
}
export interface OperationsObservation {
  id: string;
  feedId: string;
  projectId: string | null;
  scope: string;
  severity: 'error' | 'warning' | 'info';
  status: 'open' | 'running' | 'resolved' | 'unknown';
  title: string;
  detail: string;
  observedAt: string | null;
  evidenceUrl?: string;
}
export interface OperationsSnapshot {
  schemaVersion: 'operations.v1';
  generatedAt: string;
  projects: OperationsProject[];
  families: OperationsFamily[];
  feeds: OperationsFeed[];
  observations: OperationsObservation[];
}

const health = ['healthy', 'failing', 'degraded', 'unknown', 'running', 'attention', 'unavailable'];
const freshness = ['current', 'stale', 'missing'];
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const boundedText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 2000;
const text = (value: unknown): value is string =>
  boundedText(value) && !/\/(?:Users|home|private|tmp)\/[^\s]/.test(value);
const date = (value: unknown) =>
  value === null || (text(value) && Number.isFinite(Date.parse(value)));
const textFields = (value: Record<string, unknown>, keys: string[]) =>
  keys.every((key) => text(value[key]));
function safeUrl(value: unknown): boolean {
  if (value === undefined) return true;
  if (!boundedText(value)) return false;
  try {
    const url = new URL(value);
    return (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      ![...url.searchParams.keys()].some((key) =>
        /token|secret|password|key|authorization/i.test(key),
      )
    );
  } catch {
    return false;
  }
}
function validProject(value: unknown): value is OperationsProject {
  return (
    record(value) &&
    textFields(value, ['id', 'name']) &&
    ['public', 'internal'].includes(String(value.audience)) &&
    typeof value.kind === 'string' &&
    /^[a-z][a-z0-9-]{0,59}$/u.test(value.kind)
  );
}
function validFamily(value: unknown): value is OperationsFamily {
  return (
    record(value) &&
    textFields(value, ['id', 'name', 'producer', 'collector', 'limitations']) &&
    typeof value.connected === 'boolean'
  );
}
function validLocalCi(value: unknown): value is LocalCiQualification {
  return (
    record(value) &&
    Object.keys(value).sort().join(',') === 'checkedAt,status' &&
    typeof value.checkedAt === 'string' &&
    Number.isFinite(Date.parse(value.checkedAt)) &&
    new Date(value.checkedAt).toISOString() === value.checkedAt &&
    typeof value.status === 'string' &&
    ['passed', 'failed', 'stale', 'unverified'].includes(value.status)
  );
}
function validLocalCiFeed(value: Record<string, unknown>): boolean {
  if (value.localQualification === undefined) return true;
  return (
    value.familyId === 'mcp-health' &&
    typeof value.id === 'string' &&
    value.id.startsWith('mcp:local:') &&
    value.observedAt === null &&
    value.freshness === 'missing' &&
    value.health === 'unavailable' &&
    validLocalCi(value.localQualification)
  );
}
function validLocalRuntimeFeed(value: Record<string, unknown>): boolean {
  if (value.localRuntime === undefined) return true;
  return (
    value.familyId === 'mcp-health' &&
    typeof value.id === 'string' &&
    value.id.startsWith('mcp:local:') &&
    value.observedAt === null &&
    value.freshness === 'missing' &&
    value.health === 'unavailable' &&
    validLocalCi(value.localRuntime)
  );
}
const qualifiedUsageSources: Readonly<Record<string, string>> = {
  'fleet-social': 'fleet-social.aggregate-ledger',
  'domain-inbox': 'domain-inbox.owner-workflows',
  daddyrad: 'daddyrad.native-sessions',
};
function validQualifiedEmptyUsage(value: Record<string, unknown>): boolean {
  if (value.qualifiedEmptyUsage === undefined) return true;
  if (!Array.isArray(value.projectIds) || value.projectIds.length !== 1) return false;
  const id = value.projectIds[0];
  return (
    value.qualifiedEmptyUsage === true &&
    value.familyId === 'usage' &&
    typeof id === 'string' &&
    Object.hasOwn(qualifiedUsageSources, id) &&
    value.id === `usage:${id}` &&
    value.producer === qualifiedUsageSources[id] &&
    typeof value.observedAt === 'string' &&
    date(value.observedAt) &&
    value.freshness === 'missing' &&
    value.health === 'unknown'
  );
}
function validTelemetryNotApplicable(value: Record<string, unknown>): boolean {
  if (value.telemetryNotApplicable === undefined) return true;
  return (
    value.telemetryNotApplicable === true &&
    value.familyId === 'runtime-telemetry' &&
    typeof value.id === 'string' &&
    ((value.id.startsWith('runtime:') && value.producer === 'App Health SDKs') ||
      (value.id.startsWith('analytics:') && value.producer === 'App Health analytics')) &&
    Array.isArray(value.projectIds) &&
    value.projectIds.length > 0 &&
    value.observedAt === null &&
    value.freshness === 'missing' &&
    value.health === 'unknown'
  );
}
function validUsageNotApplicable(value: Record<string, unknown>): boolean {
  if (value.usageNotApplicable === undefined) return true;
  return (
    value.usageNotApplicable === true &&
    value.familyId === 'usage' &&
    value.producer === 'app-health.browser-report' &&
    Array.isArray(value.projectIds) &&
    value.projectIds.length === 1 &&
    value.id === `usage:${value.projectIds[0]}` &&
    value.observedAt === null &&
    value.freshness === 'missing' &&
    value.health === 'unknown' &&
    value.qualifiedEmptyUsage === undefined
  );
}
function validFeedQualifications(value: Record<string, unknown>): boolean {
  return (
    validLocalCiFeed(value) &&
    validLocalRuntimeFeed(value) &&
    validQualifiedEmptyUsage(value) &&
    validTelemetryNotApplicable(value) &&
    validUsageNotApplicable(value)
  );
}
function validFeed(value: unknown): value is OperationsFeed {
  return (
    record(value) &&
    textFields(value, [
      'id',
      'familyId',
      'name',
      'producer',
      'collector',
      'summary',
      'limitations',
    ]) &&
    Array.isArray(value.projectIds) &&
    value.projectIds.every(text) &&
    date(value.collectedAt) &&
    date(value.observedAt) &&
    health.includes(String(value.health)) &&
    freshness.includes(String(value.freshness)) &&
    safeUrl(value.evidenceUrl) &&
    validFeedQualifications(value) &&
    (value.maximumAgeMs === undefined ||
      (typeof value.maximumAgeMs === 'number' &&
        value.maximumAgeMs >= 60_000 &&
        value.maximumAgeMs <= 365 * 86_400_000))
  );
}
function validObservation(value: unknown): value is OperationsObservation {
  return (
    record(value) &&
    textFields(value, ['id', 'feedId', 'scope', 'title', 'detail']) &&
    (value.projectId === null || text(value.projectId)) &&
    date(value.observedAt) &&
    ['error', 'warning', 'info'].includes(String(value.severity)) &&
    ['open', 'running', 'resolved', 'unknown'].includes(String(value.status)) &&
    safeUrl(value.evidenceUrl)
  );
}
function uniqueIds(values: { id: string }[]): boolean {
  return new Set(values.map((value) => value.id)).size === values.length;
}
function boundedArray(
  value: unknown,
  maximum: number,
  validate: (value: unknown) => boolean,
): boolean {
  return Array.isArray(value) && value.length <= maximum && value.every(validate);
}
function validEnvelope(value: unknown): value is OperationsSnapshot {
  if (!record(value)) return false;
  return (
    value.schemaVersion === 'operations.v1' &&
    text(value.generatedAt) &&
    Number.isFinite(Date.parse(value.generatedAt)) &&
    boundedArray(value.projects, 500, validProject) &&
    boundedArray(value.families, 100, validFamily) &&
    boundedArray(value.feeds, 5000, validFeed) &&
    boundedArray(value.observations, 10000, validObservation)
  );
}
function validRelationships(snapshot: OperationsSnapshot): boolean {
  const projects = new Set(snapshot.projects.map((entry) => entry.id));
  const families = new Set(snapshot.families.map((entry) => entry.id));
  const feeds = new Set(snapshot.feeds.map((entry) => entry.id));
  const validFeedScope = (feed: OperationsFeed) =>
    families.has(feed.familyId) && feed.projectIds.every((id) => projects.has(id));
  const validObservationScope = (entry: OperationsObservation) =>
    feeds.has(entry.feedId) && (entry.projectId === null || projects.has(entry.projectId));
  return (
    [snapshot.projects, snapshot.families, snapshot.feeds, snapshot.observations].every(
      uniqueIds,
    ) &&
    snapshot.feeds.every(validFeedScope) &&
    snapshot.observations.every(validObservationScope)
  );
}
function publicFeed(feed: OperationsFeed): OperationsFeed {
  const {
    id,
    familyId,
    name,
    projectIds,
    producer,
    collector,
    collectedAt,
    observedAt,
    freshness,
    health,
    summary,
    limitations,
    evidenceUrl,
    maximumAgeMs,
    localQualification,
    localRuntime,
    qualifiedEmptyUsage,
    usageNotApplicable,
    telemetryNotApplicable,
  } = feed;
  return {
    id,
    familyId,
    name,
    projectIds,
    producer,
    collector,
    collectedAt,
    observedAt,
    freshness,
    health,
    summary,
    limitations,
    ...(evidenceUrl ? { evidenceUrl } : {}),
    ...(maximumAgeMs ? { maximumAgeMs } : {}),
    ...(qualifiedEmptyUsage ? { qualifiedEmptyUsage } : {}),
    ...(usageNotApplicable ? { usageNotApplicable } : {}),
    ...(telemetryNotApplicable ? { telemetryNotApplicable } : {}),
    ...(localRuntime
      ? { localRuntime: { checkedAt: localRuntime.checkedAt, status: localRuntime.status } }
      : {}),
    ...(localQualification
      ? {
          localQualification: {
            status: localQualification.status,
            checkedAt: localQualification.checkedAt,
          },
        }
      : {}),
  };
}
function publicObservation(entry: OperationsObservation): OperationsObservation {
  const { id, feedId, projectId, scope, severity, status, title, detail, observedAt, evidenceUrl } =
    entry;
  return {
    id,
    feedId,
    projectId,
    scope,
    severity,
    status,
    title,
    detail,
    observedAt,
    ...(evidenceUrl ? { evidenceUrl } : {}),
  };
}
export function readOperationsSnapshot(value: unknown): OperationsSnapshot {
  if (!validEnvelope(value)) throw new Error('Invalid operations snapshot');
  if (!validRelationships(value)) throw new Error('Invalid operations relationships');
  return {
    schemaVersion: 'operations.v1',
    generatedAt: value.generatedAt,
    projects: value.projects.map(({ id, name, audience, kind }) => ({ id, name, audience, kind })),
    families: value.families.map(({ id, name, producer, collector, connected, limitations }) => ({
      id,
      name,
      producer,
      collector,
      connected,
      limitations,
    })),
    feeds: value.feeds.map(publicFeed),
    observations: value.observations.map(publicObservation),
  };
}

function sourceFreshness(
  feed: OperationsFeed,
  timestamp: string | null,
  maximum: number,
  now: number,
): OperationsFreshness {
  if (feed.freshness === 'missing' || !timestamp) return 'missing';
  return now - Date.parse(timestamp) > maximum || Date.parse(timestamp) > now + 300_000
    ? 'stale'
    : feed.freshness;
}
function ageLocalMcp(
  feed: OperationsFeed,
  now: number,
  maximum: number,
  observations: OperationsSnapshot['observations'],
): OperationsFeed {
  const localRuntime = feed.localRuntime
    ? runtimeObservationCurrent(feed.localRuntime, now, maximum)
    : undefined;
  if (localRuntime?.status === 'stale') {
    for (let index = 0; index < observations.length; index++) {
      const observation = observations[index];
      if (observation.feedId === feed.id && observation.scope === 'device-mcp')
        observations[index] = {
          ...observation,
          status: 'unknown',
          severity: 'info',
          detail: 'Last owner device check failed; its observation is stale.',
        };
    }
  }
  return {
    ...feed,
    ...(localRuntime
      ? { localRuntime, limitations: localMcpLimitations(feed.id, localRuntime) }
      : {}),
    summary: localMcpSummary(feed.localQualification, now, maximum, localRuntime),
  };
}

export function expireQualifiedEmptyUsage(
  feed: OperationsFeed,
  observations: OperationsSnapshot['observations'],
  reason: 'expired' | 'unsupported' = 'expired',
): OperationsFeed {
  const { qualifiedEmptyUsage: _qualification, ...expired } = feed;
  const summary = 'Usage reading unavailable; this is not zero use.';
  const index = observations.findIndex(
    (row) => row.id === `${feed.id}:finding` && row.feedId === feed.id && row.scope === 'collector',
  );
  if (index !== -1)
    observations[index] = {
      ...observations[index],
      severity: 'warning',
      status: 'open',
      title: `${feed.name.replace(/ · automatic usage$/, '')}: missing usage evidence`,
      detail: summary,
    };
  return {
    ...expired,
    summary,
    limitations:
      reason === 'expired'
        ? `Last qualified check at ${feed.observedAt} has expired; a fresh production observation is required.`
        : `Production source checked at ${feed.observedAt}; no numeric usage reading was retained.`,
  };
}

export function qualifiedEmptyUsageExpired(feed: OperationsFeed, now: number): boolean {
  if (!feed.qualifiedEmptyUsage || !feed.observedAt) return false;
  const checked = Date.parse(feed.observedAt);
  return now - checked > 86_400_000 || checked > now + 300_000;
}

export function currentOperationsSnapshot(
  snapshot: OperationsSnapshot,
  now = Date.now(),
): OperationsSnapshot {
  const collectionBased = new Set([
    'browser-errors',
    'github-ci',
    'github-schedules',
    'github-security',
    'deployments',
    'runners',
  ]);
  const observations = [...snapshot.observations];
  const observedFeeds = new Set(observations.map(({ feedId }) => feedId));
  return {
    ...snapshot,
    feeds: snapshot.feeds.map<OperationsFeed>((feed) => {
      const timestamp = collectionBased.has(feed.familyId) ? feed.collectedAt : feed.observedAt;
      const maximum =
        feed.maximumAgeMs ??
        (['usage', 'deployments', 'runners'].includes(feed.familyId) ? 86_400_000 : 3_600_000);
      const freshness = sourceFreshness(feed, timestamp, maximum, now);
      if (qualifiedEmptyUsageExpired(feed, now))
        return expireQualifiedEmptyUsage(feed, observations);
      if (feed.localQualification ?? feed.localRuntime)
        return ageLocalMcp(feed, now, maximum, observations);
      if (feed.familyId === 'mcp-health' && freshness === 'stale') {
        if (!observedFeeds.has(feed.id)) {
          observations.push({
            id: `${feed.id}:finding`,
            feedId: feed.id,
            projectId: feed.projectIds.length === 1 ? feed.projectIds[0] : null,
            scope: 'mcp',
            severity: 'warning',
            status: 'unknown',
            title: feed.name,
            detail: feed.summary,
            observedAt: feed.observedAt,
            ...(feed.evidenceUrl ? { evidenceUrl: feed.evidenceUrl } : {}),
          });
        }
        return { ...feed, freshness, health: feed.health === 'failing' ? 'failing' : 'unknown' };
      }
      return { ...feed, freshness };
    }),
    observations,
  };
}
