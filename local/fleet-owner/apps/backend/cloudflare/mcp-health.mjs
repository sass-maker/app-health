import { localMcpSummary } from '../../../../../packages/contracts/src/operations.ts';

// Connection identities owned by the production MCP monitor. Portfolio membership
// is always supplied by the current App Health catalog, including on reads.
const publicChecks = [
  'health',
  'host-isolation',
  'initialize',
  'tools-readonly',
  'representative-read',
  'mutation-absence',
  'pagination',
];
const oauthChecks = [
  'health',
  'host-isolation',
  'oauth-challenge',
  'oauth-resource',
  'oauth-server',
];
const directOAuth = ['direct-oauth-challenge', 'direct-oauth-resource', 'direct-oauth-server'];
const hosted = (plugin, projectId, name, scope, required) => ({
  plugin,
  projectId,
  name,
  scope,
  required,
});
export const mcpConnections = [
  hosted('saas-maker', 'saas-maker', 'SaaS Maker · first-party MCP', 'public', [
    'first-party-initialize',
    'first-party-tools-readonly',
    'first-party-representative-read',
    'first-party-pagination',
  ]),
  hosted('calorie', 'calorie', 'Calorie · account MCP', 'protected', oauthChecks),
  hosted('anime-list', 'anime-list', 'Anime List · account MCP', 'protected', [
    ...oauthChecks,
    'native-public-read',
  ]),
  hosted('paths', 'what-it-takes-to-win', 'Paths · gateway MCP', 'public', publicChecks),
  hosted('starboard', 'starboard', 'Starboard · gateway MCP', 'public', publicChecks),
  hosted('high-signal', 'high-signal', 'High Signal · gateway MCP', 'public', publicChecks),
  hosted('high-signal-native', 'high-signal', 'High Signal · native MCP', 'public', [
    'direct-initialize',
    'direct-tools-read',
    'direct-representative-read',
  ]),
  hosted(
    'significant-hobbies',
    'live',
    'Significant Hobbies · gateway MCP',
    'public',
    publicChecks,
  ),
  hosted(
    'swe-interview-prep',
    'swe-interview-prep',
    'SWE Interview Prep · account MCP',
    'protected',
    oauthChecks,
  ),
  hosted('techdata', 'techdata', 'TechData · gateway MCP', 'public', [
    ...publicChecks,
    'product-hunt-read',
    'nomad-read',
    'podcast-episodes-read',
    'research-papers-read',
  ]),
  hosted('research-papers', 'techdata', 'Research Papers · public MCP', 'public', publicChecks),
  hosted('anchor', 'anchor', 'Anchor · account MCP', 'protected', directOAuth),
  hosted('fleet-owner', 'app-health', 'App Health · Fleet owner MCP', 'protected', directOAuth),
  hosted('app-health-core', 'app-health', 'App Health · workspace MCP', 'protected', [
    'direct-auth-boundary',
  ]),
  hosted('rolepatch', 'rolepatch', 'RolePatch · account MCP', 'protected', [
    'direct-initialize',
    'direct-tools-catalog',
    ...directOAuth,
  ]),
  hosted('domain-inbox', 'domain-inbox', 'Fleet Mail · account MCP', 'protected', directOAuth),
];

// Device runtimes remain unmeasured in the cloud. A separately qualified CI
// step can establish source and fixture health without contacting the device.
export const localMcpConnections = [
  ['codevetter', 'CodeVetter'],
  ['pace', 'Pace'],
  ['posttrainllm', 'PostTrainLLM'],
  ['fleet-social', 'Fleet Social / Mashup'],
  ['free-ai', 'Free AI'],
  ['knowledge-base', 'Knowledge Base'],
  ['rolepatch', 'RolePatch'],
  ['app-health', 'App Health'],
  ['meme-lab', 'Meme Lab'],
  ['nutrition-formula-engine', 'Nutrition Formula Engine'],
  ['daddyrad', 'DaddyRad / StorageDaddy'],
  ['techdata', 'TechData'],
  ['domain-inbox', 'Fleet Mail'],
];

// Pin the identity of each existing CI workflow and its adapter-specific step.
// GitHub Actions receipts report source/fixture qualification, never device state.
const localCiSources = new Map([
  ['codevetter', ['Codevetter/codevetter', 'ci.yml', 'Rust core, CLI, and MCP contracts']],
  ['pace', ['HeyPace/pace', 'ci.yml', 'Test Pace MCP catalogue over stdio']],
  ['posttrainllm', ['PostTrainLLM/posttrainllm', 'ci.yml', 'Verify local MCP stdio client']],
  ['fleet-social', ['sass-maker/fleet-social', 'ci.yml', 'Run uv run --extra mcp pytest -q']],
  ['free-ai', ['sass-maker/saas-maker', 'mcp-ci.yml', 'Run pnpm check']],
  ['knowledge-base', ['sass-maker/knowledge-base', 'ci.yml', 'Run pnpm test:coverage']],
  ['rolepatch', ['Significant-Hobbies/rolepatch', 'ci.yml', 'Run pnpm quality']],
  ['app-health', ['sass-maker/app-health', 'ci.yml', 'Run pnpm run test:backend:ci']],
  ['meme-lab', ['Significant-Hobbies/meme-lab', 'ci.yml', 'Run pnpm test']],
  ['nutrition-formula-engine', ['Significant-Hobbies/nutrition-formula-engine', 'ci.yml', 'Run uv run --locked --python 3.12 --project mcp python -B -m unittest discover -s mcp -v']],
  ['daddyrad', ['sass-maker/saas-maker', 'daddyrad-mcp-ci.yml', 'Run node apps/mcp/local/daddyrad/scripts/check.mjs']],
  ['techdata', ['High-Signal-App/techdata', 'ci.yml', 'Run pnpm run test']],
  ['domain-inbox', ['sass-maker/fleet-mail', 'ci.yml', 'Run pnpm test']],
]);

export const mcpHealthMetadataKey = 'cloud:mcp-health';
export const mcpHealthLimit = 48 * 1024;
export const mcpHealthMaximumAgeMs = 36 * 3_600_000;

const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => record(value) && Object.keys(value).sort().join(',') === keys;
const invalid = () => {
  throw Object.assign(new Error('Invalid MCP health receipt'), { statusCode: 400 });
};
const pluginIds = new Set(mcpConnections.map(({ plugin }) => plugin));
const requiredChecks = mcpConnections.flatMap(({ plugin, required }) =>
  required.map((id) => `${plugin}/${id}`),
);
const checkId = /^[a-z][a-z0-9-]{0,79}$/u;
const reason = /^[a-z][a-z0-9_]{0,79}$/u;
const allowedPaginationSkip = ({ id, skipReason }) =>
  ['pagination', 'first-party-pagination', 'authenticated-pagination'].includes(id) &&
  skipReason === 'pagination_dataset_too_small';

function qualifyLocalCi(rows, receiptAt, now, identity) {
  // During rollout validate the complete former receipt before dropping its retired row.
  if (!Array.isArray(rows)) invalid();
  const sources = new Map(localCiSources);
  if (rows.length === sources.size + 1) {
    sources.set('anchor', ['Significant-Hobbies/anchor', 'native-review.yml', 'Verify shared package']);
  }
  if (rows.length !== sources.size) invalid();
  const seen = new Set();
  const runs = new Map();
  const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
  const isRunId = (value) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/u.test(value);
  return rows.map((row) => {
    if (!exactKeys(row, 'checkedAt,projectId,repo,runId,runRevision,sourceRevision,status,step,workflow')) invalid();
    const source = sources.get(row.projectId);
    if (!source || seen.has(row.projectId) || row.repo !== source[0] || row.workflow !== source[1] ||
        !['passed', 'failed', 'stale', 'unverified'].includes(row.status) ||
        (row.step !== null && row.step !== source[2]) ||
        (row.sourceRevision !== null && !isSha(row.sourceRevision)) ||
        (row.runRevision !== null && !isSha(row.runRevision)) ||
        (row.runId !== null && !isRunId(row.runId)) ||
        ((row.runId === null) !== (row.runRevision === null)) ||
        (row.step !== null && row.runId === null) ||
        typeof row.checkedAt !== 'string' || !Number.isFinite(Date.parse(row.checkedAt)) ||
        new Date(row.checkedAt).toISOString() !== row.checkedAt ||
        Date.parse(row.checkedAt) > Date.parse(now) + 60_000 ||
        Math.abs(Date.parse(row.checkedAt) - Date.parse(receiptAt)) > 3_600_000) invalid();
    const exact = row.sourceRevision !== null && row.sourceRevision === row.runRevision &&
      row.runId !== null && row.step === source[2];
    if ((row.status === 'passed' || row.status === 'failed') && !exact) invalid();
    if (row.runId !== null) {
      if (row.repo === 'sass-maker/saas-maker' && row.runId === identity.runId) invalid();
      const key = `${row.repo}/${row.runId}`;
      const run = JSON.stringify([row.workflow, row.runRevision]);
      if (runs.has(key) && runs.get(key) !== run) invalid();
      runs.set(key, run);
    }
    seen.add(row.projectId);
    return {projectId:row.projectId, repo:row.repo, workflow:row.workflow, checkedAt:row.checkedAt,
      sourceRevision:row.sourceRevision,runId:row.runId,runRevision:row.runRevision,status:row.status,step:row.step};
  }).filter(row => row.projectId !== 'anchor').sort((a,b)=>a.projectId.localeCompare(b.projectId));
}

export function qualifyMcpHealth(input, identity, now = new Date().toISOString()) {
  if (
    !exactKeys(input, Object.hasOwn(input ?? {}, 'localQualification')
      ? 'checkedAt,checks,localQualification,runAttempt,runId,schemaVersion,sourceRevision,summary'
      : 'checkedAt,checks,runAttempt,runId,schemaVersion,sourceRevision,summary') ||
    input.schemaVersion !== 1 ||
    !identity ||
    input.runId !== identity.runId ||
    input.runAttempt !== identity.runAttempt ||
    input.sourceRevision !== identity.sourceRevision ||
    !/^[1-9][0-9]{0,19}$/u.test(input.runId) ||
    !Number.isSafeInteger(input.runAttempt) ||
    input.runAttempt < 1 ||
    input.runAttempt > 999999 ||
    !/^[a-f0-9]{40}$/u.test(input.sourceRevision) ||
    typeof input.checkedAt !== 'string' ||
    !Number.isFinite(Date.parse(input.checkedAt)) ||
    new Date(input.checkedAt).toISOString() !== input.checkedAt ||
    Date.parse(input.checkedAt) > Date.parse(now) + 60_000 ||
    Date.parse(input.checkedAt) < Date.parse(now) - mcpHealthMaximumAgeMs ||
    !Array.isArray(input.checks) ||
    input.checks.length < 1 ||
    input.checks.length > 180
  )
    invalid();
  const seen = new Set();
  const summary = { passed: 0, failed: 0, skipped: 0, total: input.checks.length };
  const checks = input.checks
    .map((row) => {
      if (
        !record(row) ||
        !pluginIds.has(row.plugin) ||
        typeof row.id !== 'string' ||
        !checkId.test(row.id) ||
        !['passed', 'failed', 'skipped'].includes(row.status)
      )
        invalid();
      const field =
        row.status === 'failed' ? 'errorCode' : row.status === 'skipped' ? 'skipReason' : null;
      if (
        !exactKeys(
          row,
          field === 'errorCode'
            ? 'errorCode,id,plugin,status'
            : field === 'skipReason'
              ? 'id,plugin,skipReason,status'
              : 'id,plugin,status',
        ) ||
        (field && (typeof row[field] !== 'string' || !reason.test(row[field])))
      )
        invalid();
      const key = `${row.plugin}/${row.id}`;
      if (seen.has(key)) invalid();
      seen.add(key);
      summary[row.status]++;
      return {
        plugin: row.plugin,
        id: row.id,
        status: row.status,
        ...(field ? { [field]: row[field] } : {}),
      };
    })
    .sort((a, b) => a.plugin.localeCompare(b.plugin) || a.id.localeCompare(b.id));
  if (
    !exactKeys(input.summary, 'failed,passed,skipped,total') ||
    Object.keys(summary).some((key) => input.summary[key] !== summary[key]) ||
    requiredChecks.some((key) => !seen.has(key))
  )
    invalid();
  return {
    schemaVersion: 1,
    checkedAt: input.checkedAt,
    checks,
    summary,
    runId: input.runId,
    runAttempt: input.runAttempt,
    sourceRevision: input.sourceRevision,
    ...(Object.hasOwn(input, 'localQualification')
      ? { localQualification: qualifyLocalCi(input.localQualification, input.checkedAt, now, identity) }
      : {}),
  };
}

function receiptCiIdentities(receipt) {
  const monitorKey = `sass-maker/saas-maker/${receipt.runId}`;
  const identities = new Map([[monitorKey, ['mcp-production-monitor.yml', receipt.sourceRevision]]]);
  for (const row of receipt.localQualification ?? []) {
    if (row.runId === null) continue;
    const key = `${row.repo}/${row.runId}`;
    // The authenticated monitor identity is authoritative even when a legacy
    // local row incorrectly reused that run ID.
    if (key === monitorKey) continue;
    const known = identities.get(key);
    if (known && (known[0] !== row.workflow ||
        (known[1] !== null && row.runRevision !== null && known[1] !== row.runRevision))) {
      // Conflicting legacy rows establish ambiguity, never a qualified identity.
      identities.set(key, [null, null]);
    } else {
      identities.set(key, [row.workflow, row.runRevision ?? known?.[1] ?? null]);
    }
  }
  return identities;
}

// Retain the 512 most recently observed run identities for same-seed replay
// protection. This bounds the existing metadata row without an extra write or
// scheduled job. Identical runs remain recent while the collector observes them.
const ciIdentityLimit = 512;
function recordCiIdentities(known, receipt) {
  for (const [key, [workflow, revision]] of receiptCiIdentities(receipt)) {
    const identity = known.get(key);
    if (identity && (identity[0] !== workflow ||
        (identity[1] !== null && revision !== null && identity[1] !== revision))) return false;
    known.delete(key);
    known.set(key, [workflow, revision ?? identity?.[1] ?? null]);
  }
  return true;
}

function reconcileCiIdentities(previous, receipt) {
  const known = new Map(previous?.ciIdentities ?? []);
  if (previous && !recordCiIdentities(known, previous.receipt)) return null;
  if (!recordCiIdentities(known, receipt)) return null;
  return [...known].slice(-ciIdentityLimit);
}

export function mcpHealthPublication(previous, receipt, seedDigest) {
  const sameSeed = previous?.seedDigest === seedDigest ? previous : null;
  if (sameSeed) {
    const last = sameSeed.receipt;
    if (last.runId === receipt.runId && last.runAttempt === receipt.runAttempt) {
      return { state: JSON.stringify(last) === JSON.stringify(receipt) ? 'unchanged' : 'conflict' };
    }
    if (
      BigInt(last.runId) > BigInt(receipt.runId) ||
      (last.runId === receipt.runId && last.runAttempt > receipt.runAttempt)
    )
      return { state: 'conflict' };
    if (Date.parse(last.checkedAt) >= Date.parse(receipt.checkedAt)) return { state: 'conflict' };
  }
  const ciIdentities = reconcileCiIdentities(sameSeed, receipt);
  if (!ciIdentities) return { state: 'conflict' };
  return { state: 'accepted', next: {
    seedDigest, receipt,
    ...(ciIdentities.length > 1 || sameSeed?.ciIdentities || sameSeed?.receipt.localQualification || receipt.localQualification
      ? { ciIdentities } : {}),
  } };
}

export function mcpHealthRows(receipt, activeIds, now) {
  const active = new Set(activeIds);
  const rows = mcpConnections
    .filter(({ projectId }) => active.has(projectId))
    .map((connection) => {
      const checks = receipt?.checks.filter(({ plugin,id }) => plugin === connection.plugin && !id.startsWith('source-review-')) ?? [];
      const missing = connection.required.filter((id) => !checks.some((check) => check.id === id));
      const failed = checks.filter(({ status }) => status === 'failed');
      const skipped = checks.filter(({ status }) => status === 'skipped');
      const passed = checks.length - failed.length - skipped.length;
      const observedAt = checks.length ? receipt.checkedAt : null;
      const freshness =
        observedAt === null
          ? 'missing'
          : Date.parse(now) - Date.parse(observedAt) > mcpHealthMaximumAgeMs
            ? 'stale'
            : 'current';
      const skippedRequired = skipped.some(
        (check) => connection.required.includes(check.id) && !allowedPaginationSkip(check),
      );
      const health =
        freshness === 'missing'
          ? 'unavailable'
          : failed.length
            ? 'failing'
            : freshness === 'stale' || missing.length || skippedRequired
              ? 'unknown'
              : connection.scope === 'protected'
                ? 'attention'
                : 'healthy';
      const limit =
        connection.scope === 'protected'
          ? 'Cloud verification covers the protocol and authentication boundary. Signed-in account tool reads are unmeasured.'
          : 'Scheduled public protocol and bounded read-only checks.';
      const failureDetails = failed
        .slice(0, 5)
        .map(({ id, errorCode }) => `${id}: ${errorCode}`)
        .join('; ');
      const summary = [
        `${passed} passed · ${failed.length} failed · ${skipped.length} skipped.`,
        missing.length ? `${missing.length} expected checks missing.` : '',
        skippedRequired ? 'Required checks were skipped without a qualified pagination exemption.' : '',
        failureDetails,
        failed.length > 5 ? `${failed.length - 5} more failures in source evidence.` : '',
      ].filter(Boolean).join(' ');
      return {
        id: `mcp:${connection.plugin}`,
        name: connection.name,
        projectId: connection.projectId,
        observedAt,
        freshness,
        health,
        scope: connection.scope,
        checks,
        summary: checks.length
          ? summary
          : receipt
            ? 'The latest receipt omitted this connection.'
            : 'Awaiting first production receipt.',
        limitations: limit,
        ...(observedAt
          ? {
              evidenceUrl: `https://github.com/sass-maker/saas-maker/actions/runs/${receipt.runId}/attempts/${receipt.runAttempt}`,
            }
          : {}),
      };
    });
  for (const [projectId, name] of localMcpConnections) {
    if (!active.has(projectId)) continue;
    const qualification = receipt?.localQualification?.find(row=>row.projectId===projectId);
    rows.push({
      id: `mcp:local:${projectId}`,
      projectId,
      name: `${name} · local MCP`,
      scope: 'local',
      observedAt: null,
      freshness: 'missing',
      health: 'unavailable',
      checks: [],
      summary: localMcpSummary(qualification, Date.parse(now), mcpHealthMaximumAgeMs),
      ...(qualification ? { localQualification: { status: qualification.status, checkedAt: qualification.checkedAt } } : {}),
      limitations: 'CI qualifies the adapter source and fixture execution. Actual device-local runtime is unmeasured.',
      ...(qualification?.runId ? { evidenceUrl: `https://github.com/${qualification.repo}/actions/runs/${qualification.runId}` } : {}),
    });
  }
  // Keep governance independent of runtime probes and per-device status.
  for (const projectId of active) {
    const check = receipt?.checks.find(row => row.plugin === 'saas-maker' && row.id === 'source-review-' + projectId);
    const observedAt = check ? receipt.checkedAt : null;
    const freshness = !check ? 'missing' :
      Date.parse(now) - Date.parse(observedAt) > mcpHealthMaximumAgeMs ? 'stale' : 'current';
    const health = !check ? 'unavailable' : check.status === 'failed' ? 'failing'
      : freshness !== 'current' || check.status !== 'passed' ? 'unknown' : 'healthy';
    rows.push({
      id: 'mcp:source:' + projectId, name: projectId + ' · MCP source review',
      projectId, scope: 'source', observedAt, freshness, health,
      checks: check ? [check] : [],
      summary: health === 'healthy' ? 'Tracked MCP source matches the reviewed inventory.'
        : health === 'failing' ? 'MCP source changed. Review the tool list, grants and dispatch before updating the inventory.'
        : 'No current MCP source review is available.',
      limitations: 'Checks source changes only. It does not verify live tool availability, authorization or semantic duplication.',
      ...(check ? { evidenceUrl: `https://github.com/sass-maker/saas-maker/actions/runs/${receipt.runId}/attempts/${receipt.runAttempt}` } : {}),
    });
  }
  return rows;
}
