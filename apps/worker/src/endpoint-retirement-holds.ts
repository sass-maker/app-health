import type { D1DatabaseLike } from './d1-adapter.js';
import { ENDPOINT_COLD_ROW_COLUMNS, type EndpointRollupColdRow } from './endpoint-cold-archive.js';

/** Holds are installed by operators when verified history must stay hot. */
export async function hasEndpointMinuteHolds(db: D1DatabaseLike): Promise<boolean> {
  const table = await db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'endpoint_retirement_holds'",
    )
    .first();
  if (!table) return false;
  return Boolean(
    await db
      .prepare('SELECT 1 FROM endpoint_retirement_holds WHERE resolution_ms = 60000 LIMIT 1')
      .first(),
  );
}

export async function nextUnheldEndpoint(
  db: D1DatabaseLike,
  minuteCutoff: number,
  hourCutoff: number,
): Promise<EndpointRollupColdRow | null> {
  // Seek once at the beginning of each scope and after each hold. The first
  // eligible minute lies at one of these index seeks, even for consecutive holds.
  return db
    .prepare(
      `WITH starts AS (
    SELECT app_id, id AS environment_id, 0 AS since FROM environments
    UNION ALL
    SELECT app_id, environment_id, bucket_to FROM endpoint_retirement_holds
    WHERE resolution_ms = 60000 AND bucket_to < ?1
  ), choices AS MATERIALIZED (
    SELECT (SELECT r.rowid FROM endpoint_rollups r
      WHERE r.app_id = s.app_id AND r.environment_id = s.environment_id
        AND r.resolution_ms = 60000 AND r.bucket_start >= s.since AND r.bucket_start < ?1
      ORDER BY r.bucket_start LIMIT 1) AS rid FROM starts s
  )
  SELECT ${ENDPOINT_COLD_ROW_COLUMNS.join(',')} FROM endpoint_rollups WHERE rowid = COALESCE(
    (SELECT r.rowid FROM choices c CROSS JOIN endpoint_rollups r ON r.rowid = c.rid
      WHERE NOT EXISTS (SELECT 1 FROM endpoint_retirement_holds h
        WHERE h.app_id = r.app_id AND h.environment_id = r.environment_id
          AND h.resolution_ms = r.resolution_ms
          AND h.bucket_from <= r.bucket_start AND h.bucket_to > r.bucket_start)
      ORDER BY r.bucket_start, r.rowid LIMIT 1),
    (SELECT rowid FROM endpoint_rollups WHERE resolution_ms = 3600000 AND bucket_start < ?2
      ORDER BY bucket_start LIMIT 1))`,
    )
    .bind(minuteCutoff, hourCutoff)
    .first<EndpointRollupColdRow>();
}
