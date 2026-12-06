CREATE TABLE IF NOT EXISTS endpoint_retirement_holds (
  app_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  resolution_ms INTEGER NOT NULL CHECK (resolution_ms=60000),
  bucket_from INTEGER NOT NULL CHECK (bucket_from>=0 AND bucket_from%86400000=0),
  bucket_to INTEGER NOT NULL CHECK (bucket_to=bucket_from+86400000),
  PRIMARY KEY (app_id,environment_id,resolution_ms,bucket_from)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS endpoint_retirement_hold_guard
BEFORE UPDATE OF source_removed_at ON endpoint_cold_archives
WHEN OLD.source_removed_at IS NULL AND NEW.source_removed_at IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM endpoint_retirement_holds h
   WHERE h.app_id=NEW.app_id AND h.environment_id=NEW.environment_id
     AND h.resolution_ms=NEW.resolution_ms
     AND h.bucket_from < NEW.bucket_to AND h.bucket_to > NEW.bucket_from
 )
BEGIN
  SELECT RAISE(ABORT, 'Endpoint retirement range held');
END;

CREATE TABLE IF NOT EXISTS endpoint_minute_maintenance_leases (
  day INTEGER PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
