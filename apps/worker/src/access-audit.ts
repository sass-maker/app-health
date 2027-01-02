import { WorkspaceAccessPageV1 } from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { OwnerIdentity } from './identity.js';
import { hashKey } from './crypto.js';
import { auditRoute } from './access-policy.js';

const retention = 30 * 86400000;
export type AccessChannel = 'api' | 'account' | 'mcp';

export function securitySignal(
  channel: AccessChannel,
  outcome: 'denied' | 'unavailable' | 'limit',
) {
  console.warn(JSON.stringify({ event: 'workspace_access', channel, outcome }));
}

export async function auditReference(
  workspace: string,
  kind: OwnerIdentity['authKind'],
  id: string,
) {
  return (await hashKey(JSON.stringify([workspace, kind, id]))).slice(0, 16);
}

function auditOutcome(status: number) {
  if (status === 401 || status === 403) return 'denied';
  return status >= 500 ? 'failed' : status >= 400 ? 'invalid' : 'allowed';
}

function inAuditScope(channel: AccessChannel, method: string, status: number) {
  return channel !== 'account' || method !== 'GET' || status === 403;
}

function checkWrite(
  result: { success: boolean; meta: { changes?: number } },
  channel: AccessChannel,
) {
  if (!result.success) securitySignal(channel, 'unavailable');
  else if (result.meta.changes === 0) securitySignal(channel, 'limit');
}

export async function auditAccess(
  db: D1DatabaseLike,
  owner: OwnerIdentity,
  channel: AccessChannel,
  request: Request,
  status: number,
  tool?: string,
) {
  if (!owner.workspaceId || !inAuditScope(channel, request.method, status)) return;
  try {
    const url = new URL(request.url);
    const operation = tool ?? auditRoute(url.pathname, request.method);
    const scope = auditScope(owner, url);
    const outcome = auditOutcome(status);
    const actor = await auditReference(owner.workspaceId, owner.authKind, owner.id);
    const now = Date.now();
    const day = Math.floor(now / 86400000);
    const result = await db
      .prepare(
        `INSERT INTO workspace_access_audit
      (workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,day,slot)
      SELECT ?,?,?,?,?,?,?,?,?,?,next FROM
        (SELECT coalesce(max(slot),0)+1 AS next FROM workspace_access_audit WHERE workspace_id=? AND day=?) WHERE next<=2000`,
      )
      .bind(
        owner.workspaceId,
        now,
        channel,
        actor,
        owner.apiPermission ?? owner.workspaceRole ?? 'unknown',
        operation,
        outcome,
        scope?.app_id ?? null,
        scope?.environment_id ?? null,
        day,
        owner.workspaceId,
        day,
      )
      .run();
    checkWrite(result, channel);
  } catch {
    securitySignal(channel, 'unavailable');
  }
}

export async function auditHistory(db: D1DatabaseLike, workspace: string, denied = false) {
  const { results } = await db
    .prepare(
      `SELECT sequence,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state
    FROM workspace_access_audit WHERE workspace_id=? AND occurred_at>=? ${denied ? "AND outcome='denied'" : ''}
    ORDER BY occurred_at DESC,sequence DESC LIMIT 101`,
    )
    .bind(workspace, Date.now() - retention)
    .all();
  return WorkspaceAccessPageV1.parse({ events: results.slice(0, 100), more: results.length > 100 });
}

export async function expireAudit(db: D1DatabaseLike) {
  let deleted = 0;
  const cutoff = Date.now() - retention - 1000;
  for (let batch = 0; batch < 5; batch++) {
    const result = await db
      .prepare(
        'DELETE FROM workspace_access_audit WHERE sequence IN (SELECT sequence FROM workspace_access_audit WHERE occurred_at < ? ORDER BY occurred_at LIMIT 1000)',
      )
      .bind(cutoff)
      .run();
    if (!result.success) {
      securitySignal('account', 'unavailable');
      return deleted;
    }
    deleted += result.meta.changes ?? 0;
    if ((result.meta.changes ?? 0) < 1000) return deleted;
  }
  securitySignal('account', 'limit');
  return deleted;
}

function auditScope(owner: OwnerIdentity, url: URL) {
  return owner.apiScopes?.find(
    (x) =>
      x.app_id === url.searchParams.get('app_id') &&
      x.environment_id === url.searchParams.get('environment_id'),
  );
}
