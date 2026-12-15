-- The composite primary key stores each receipt directly. The expiry index
-- remains available for oldest-first cleanup. Wrangler applies this migration
-- atomically, so a retry cannot observe a partially copied receipt inventory.
CREATE TABLE endpoint_receipts_compact (
  app_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  -- Legacy Workers delete by rowid. This virtual, collision-free key keeps
  -- their identity matching correct. Deploy composite-key cleanup before
  -- migrating. Before reverting that Worker, apply the matching rollback
  -- script in ../rollback/ to avoid a full-table scan per expiry sweep.
  rowid TEXT GENERATED ALWAYS AS (json_array(app_id, environment_id, receipt_id)) VIRTUAL,
  PRIMARY KEY (app_id, environment_id, receipt_id)
) WITHOUT ROWID;
INSERT INTO endpoint_receipts_compact (app_id, environment_id, receipt_id, seen_at)
  SELECT app_id, environment_id, receipt_id, seen_at FROM endpoint_receipts;
DROP TABLE endpoint_receipts;
ALTER TABLE endpoint_receipts_compact RENAME TO endpoint_receipts;
CREATE INDEX idx_endpoint_receipts_expiry ON endpoint_receipts (seen_at);
