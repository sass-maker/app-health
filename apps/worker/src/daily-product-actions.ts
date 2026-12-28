import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { FleetProductionMetricBindings } from './fleet-metric-summary.js';
import { readPublicJson } from './public-body.js';
import { dailyEngagementWindow } from './daily-engagement-report.js';

const issuer = 'https://token.actions.githubusercontent.com';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'));
const destination = 'https://health.sassmaker.com/v1/fleet/daily-actions';
const sources = new Map<string, readonly [string, string, string]>([
  ['1306418865', ['sass-maker/app-health', '305889503', 'private-trigger']],
  ['1158400711', ['sass-maker/free-ai', '305889503', 'free-ai']],
  ['1343107551', ['Significant-Hobbies/live', '125749502', 'live']],
  ['1163586959', ['Codevetter/starboard', '305881863', 'starboard']],
  ['1152636409', ['Significant-Hobbies/swe-interview-prep', '125749502', 'swe-interview-prep']],
  ['1173915970', ['Significant-Hobbies/karte', '125749502', 'karte']],
  ['1404321656', ['Significant-Hobbies/rolepatch', '125749502', 'rolepatch']],
]);

function sourceFor(claims: JWTPayload) {
  const source = sources.get(String(claims.repository_id));
  if (!source) return;
  const [repository, owner, id] = source;
  const immutable = repository.replace('/', '@' + owner + '/') + '@' + claims.repository_id;
  const subjects = [repository, immutable].map((name) => 'repo:' + name + ':ref:refs/heads/main');
  if (
    claims.repository !== repository ||
    claims.repository_owner_id !== owner ||
    claims.ref !== 'refs/heads/main' ||
    claims.ref_type !== 'branch' ||
    !subjects.includes(String(claims.sub)) ||
    claims.workflow_ref !== repository + '/.github/workflows/daily-actions.yml@refs/heads/main' ||
    (claims.job_workflow_ref && claims.job_workflow_ref !== claims.workflow_ref) ||
    claims.runner_environment !== 'github-hosted' ||
    !['schedule', 'workflow_dispatch'].includes(String(claims.event_name))
  )
    return;
  return id;
}

const insert = `INSERT INTO daily_product_actions(workspace_id,app_id,catalog_id,slot,day,total)
 SELECT c.workspace_id,c.app_id,c.catalog_id,?, ?, ?
 FROM current_workspace_catalog c
 JOIN workspaces w ON w.id=c.workspace_id
 JOIN apps a ON a.id=c.app_id AND a.archived_at IS NULL
 WHERE c.workspace_id=? AND w.owner_id=? AND c.catalog_id=? AND c.lifecycle IN ('active','primary')
 ON CONFLICT(workspace_id,catalog_id,slot) DO UPDATE SET
 app_id=excluded.app_id,day=excluded.day,total=excluded.total
 WHERE excluded.day>daily_product_actions.day`;

function aggregate(value: unknown, date: string) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2
  )
    return;
  const body = value as Record<string, unknown>;
  const count = body.count;
  if (
    body.date === date &&
    typeof count === 'number' &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    count <= 1000000
  )
    return count;
}

type DailyEnv = FleetProductionMetricBindings & { DB?: D1DatabaseLike };

async function privateSnapshot(body: unknown, env: DailyEnv, now: number, indiaDay: string) {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('product' in body))
    return;
  const id = body.product;
  if (id !== 'domain-inbox' && id !== 'fleet-social') return;
  const reader = env.FLEET_PRODUCTION_READ;
  if (!reader?.dailyProductTotal || !env.DB) return;
  const date = id === 'domain-inbox' ? utcYesterday(now) : indiaDay;
  const claim = await env.DB.prepare(
    `INSERT INTO private_daily_reads(workspace_id,product,day)
  SELECT c.workspace_id,c.catalog_id,? FROM current_workspace_catalog c
  JOIN workspaces w ON w.id=c.workspace_id
  WHERE c.workspace_id=? AND w.owner_id=? AND c.catalog_id=? AND c.lifecycle IN ('active','primary')
  ON CONFLICT(workspace_id,product) DO UPDATE SET day=excluded.day
  WHERE excluded.day>private_daily_reads.day`,
  )
    .bind(date, env.FLEET_PRODUCTION_WORKSPACE_ID, env.FLEET_PRODUCTION_ACCOUNT_USER_ID, id)
    .run();
  if (!claim.success || claim.meta.changes !== 1) return;
  const data = await reader.dailyProductTotal(id).catch(() => null);
  return { id, date, count: aggregate(data, date) };
}

const utcYesterday = (now: number) => new Date(now - 86400000).toISOString().slice(0, 10);

function submittedSnapshot(id: string, body: unknown, now: number, indiaDay: string) {
  const date = id === 'free-ai' ? utcYesterday(now) : indiaDay;
  return { id, date, count: aggregate(body, date) };
}

export async function handleDailyProductActions(
  request: Request,
  env: FleetProductionMetricBindings & { DB?: D1DatabaseLike },
  now = Date.now(),
) {
  const reject = (status: number) =>
    new Response(null, { status, headers: { 'cache-control': 'no-store' } });
  if (request.url !== destination || request.method !== 'POST' || request.headers.has('origin'))
    return reject(404);
  const {
    DB,
    FLEET_PRODUCTION_ACCOUNT_USER_ID: owner,
    FLEET_PRODUCTION_WORKSPACE_ID: workspace,
  } = env;
  if (!DB || !workspace || !owner) return reject(503);
  const token = request.headers
    .get('authorization')
    ?.match(/^Bearer ([A-Za-z0-9_.-]{32,8192})$/)?.[1];
  if (!token) return reject(401);
  const day = dailyEngagementWindow(null, now);
  if ('error' in day) return reject(400);
  const body = await readPublicJson(request, 128).catch(() => null);
  if (!body) return reject(400);
  const verified = await jwtVerify(token, keys, {
    issuer,
    audience: destination,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'nbf'],
    maxTokenAge: '5m',
    currentDate: new Date(now),
  }).catch(() => null);
  if (!verified) return reject(401);
  const source = sourceFor(verified.payload);
  if (!source) return reject(403);
  const snapshot =
    source === 'private-trigger'
      ? await privateSnapshot(body, env, now, day.date)
      : submittedSnapshot(source, body, now, day.date);
  if (!snapshot) return reject(400);
  // A public workflow result must not reveal whether private activity existed.
  if (snapshot.count === undefined) return reject(source === 'private-trigger' ? 204 : 400);
  const { date, count, id } = snapshot;
  const result = await DB.prepare(insert)
    .bind((Date.parse(date) / 86400000) % 31, date, count, workspace, owner, id)
    .run();
  return reject(result.success && result.meta.changes === 1 ? 204 : 409);
}
