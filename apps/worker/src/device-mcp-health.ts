import {
  DEVICE_MCP_HEALTH_INTERVAL_MS,
  DeviceMcpHealthGrantV1,
  DeviceMcpHealthReportV1,
  DeviceMcpHealthPublicationV1,
  type DeviceMcpHealthReport,
} from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import { readPublicJson } from './public-body.js';

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const grantSelect = `
  SELECT grant.publisher_id, grant.consent_epoch, grant.checked_at, grant.received_at, grant.rows_json
  FROM workspace_device_mcp_health grant
  JOIN catalog_publishers p ON p.id = grant.publisher_id AND p.workspace_id = grant.workspace_id
    AND p.approved_at IS NOT NULL AND p.revoked_at IS NULL
  WHERE grant.workspace_id = ?
`;
type Grant = {
  publisher_id: string;
  consent_epoch: string;
  checked_at: number | null;
  received_at: number | null;
  rows_json: string | null;
};
const currentGrant = (db: D1DatabaseLike, workspace: string) =>
  db.prepare(grantSelect).bind(workspace).first<Grant>();

export async function currentDeviceMcpPublisher(db: D1DatabaseLike, workspace: string) {
  return (await currentGrant(db, workspace))?.publisher_id ?? null;
}

export async function setDeviceMcpHealthGrant(
  request: Request,
  db: D1DatabaseLike,
  workspace: string,
  ownerId: string,
  now: number,
): Promise<Response> {
  const input = DeviceMcpHealthGrantV1.safeParse(await readPublicJson(request, 512));
  if (!input.success) return json(400, { error: 'Invalid device MCP health selection' });
  const { publisher_id, enabled } = input.data;
  if (!enabled) {
    await db
      .prepare(
        'DELETE FROM workspace_device_mcp_health WHERE workspace_id = ? AND publisher_id = ? AND EXISTS (SELECT 1 FROM workspaces WHERE id=? AND owner_id=?)',
      )
      .bind(workspace, publisher_id, workspace, ownerId)
      .run();
    return json(200, { ok: true });
  }
  const row = await db
    .prepare(
      `
    INSERT INTO workspace_device_mcp_health(workspace_id,publisher_id,enabled_at,consent_epoch)
      SELECT workspace_id,id,?,? FROM catalog_publishers
      WHERE workspace_id=? AND id=? AND approved_at IS NOT NULL AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM workspaces WHERE id=? AND owner_id=?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      publisher_id=excluded.publisher_id,
      enabled_at=CASE WHEN publisher_id=excluded.publisher_id THEN enabled_at ELSE excluded.enabled_at END,
      consent_epoch=CASE WHEN publisher_id=excluded.publisher_id THEN consent_epoch ELSE excluded.consent_epoch END,
      checked_at=CASE WHEN publisher_id=excluded.publisher_id THEN checked_at ELSE NULL END,
      received_at=CASE WHEN publisher_id=excluded.publisher_id THEN received_at ELSE NULL END,
      rows_json=CASE WHEN publisher_id=excluded.publisher_id THEN rows_json ELSE NULL END
    WHERE publisher_id=excluded.publisher_id OR NOT EXISTS (
      SELECT 1 FROM catalog_publishers WHERE id=workspace_device_mcp_health.publisher_id
        AND approved_at IS NOT NULL AND revoked_at IS NULL
    )
    RETURNING publisher_id
  `,
    )
    .bind(now, crypto.randomUUID(), workspace, publisher_id, workspace, ownerId)
    .first();
  return row
    ? json(200, { ok: true })
    : json(409, { error: 'Select one available publisher. Disable the prior device first.' });
}

const activeMembership = `NOT EXISTS(
        SELECT json_extract(value,'$.project_id') FROM json_each(?)
        EXCEPT SELECT catalog.catalog_id FROM current_workspace_catalog catalog
          JOIN workspace_apps membership ON membership.workspace_id=catalog.workspace_id AND membership.app_id=catalog.app_id
          JOIN apps ON apps.id=catalog.app_id AND apps.archived_at IS NULL WHERE catalog.workspace_id=?
      )`;

export async function handleDeviceMcpHealthPublisher(
  request: Request,
  db: D1DatabaseLike,
  workspace: string,
  publisher: { id: string; verifier_hash: string },
  ownerId: string,
  now: number,
): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  const input = DeviceMcpHealthPublicationV1.safeParse(await readPublicJson(request, 2048));
  const projectionHash = request.headers.get('if-match')?.match(/^"([0-9a-f]{64})"$/)?.[1];
  if (
    !input.success ||
    !projectionHash ||
    input.data.checked_at < now - 5 * 60_000 ||
    input.data.checked_at > now + 60_000
  )
    return json(400, { error: 'Invalid or stale device MCP health report' });
  const rows = JSON.stringify(
    [...input.data.rows].sort((a, b) => a.project_id.localeCompare(b.project_id)),
  );
  // The write fences authorization, current membership, monotonic observation,
  // and daily rate in the same statement. No check-then-write grant gap.
  const saved = await db
    .prepare(
      `
    UPDATE workspace_device_mcp_health SET checked_at=?,received_at=?,rows_json=?
    WHERE workspace_id=? AND publisher_id=? AND consent_epoch=? AND enabled_at<=? AND
      (checked_at IS NULL OR checked_at<?) AND (received_at IS NULL OR received_at<=?)
      AND EXISTS(SELECT 1 FROM catalog_publishers p WHERE p.id=? AND p.verifier_hash=?
        AND p.workspace_id=? AND p.approved_at IS NOT NULL AND p.revoked_at IS NULL)
      AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND owner_id=?)
      AND EXISTS(SELECT 1 FROM workspace_portfolio_snapshots WHERE workspace_id=? AND projection_hash=?)
      AND ${activeMembership}
    RETURNING checked_at
  `,
    )
    .bind(
      input.data.checked_at,
      now,
      rows,
      workspace,
      publisher.id,
      input.data.consent_epoch,
      input.data.checked_at,
      input.data.checked_at,
      now - DEVICE_MCP_HEALTH_INTERVAL_MS,
      publisher.id,
      publisher.verifier_hash,
      workspace,
      workspace,
      ownerId,
      workspace,
      projectionHash,
      rows,
      workspace,
    )
    .first();
  if (saved) return json(200, { checked_at: input.data.checked_at });
  const latest = await db
    .prepare(
      grantSelect +
        ` AND p.verifier_hash=?
    AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND owner_id=?)
    AND EXISTS(SELECT 1 FROM workspace_portfolio_snapshots WHERE workspace_id=? AND projection_hash=?)
    AND ${activeMembership}`,
    )
    .bind(
      workspace,
      publisher.verifier_hash,
      workspace,
      ownerId,
      workspace,
      projectionHash,
      rows,
      workspace,
    )
    .first<Grant>();
  if (
    latest?.publisher_id === publisher.id &&
    latest.consent_epoch === input.data.consent_epoch &&
    latest.checked_at === input.data.checked_at &&
    latest.rows_json === rows
  )
    return json(200, { checked_at: input.data.checked_at });
  return json(409, { error: 'Device health consent, membership, or daily observation changed' });
}

export async function readDeviceMcpHealth(
  db: D1DatabaseLike,
  workspace: string,
  ownerId: string,
): Promise<DeviceMcpHealthReport | null> {
  const row = await db
    .prepare(grantSelect + ' AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND owner_id=?)')
    .bind(workspace, workspace, ownerId)
    .first<Grant>();
  if (row?.checked_at == null || row.rows_json === null) return null;
  try {
    const parsed = DeviceMcpHealthReportV1.safeParse({
      checked_at: row.checked_at,
      rows: JSON.parse(row.rows_json),
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
