-- Only for a Worker rollback AFTER migration 0047. Run and verify this
-- before switching to a version that deletes receipts by rowid. If the index
-- cannot be created, keep the composite-key cleanup Worker in service.
-- The extra index temporarily restores the old three-write cost per receipt.
-- Drop idx_endpoint_receipts_legacy_rowid after composite-key cleanup is
-- active again and no legacy version can run.
CREATE INDEX IF NOT EXISTS idx_endpoint_receipts_legacy_rowid ON endpoint_receipts(rowid);
