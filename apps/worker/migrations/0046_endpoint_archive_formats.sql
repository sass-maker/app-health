-- Keep existing manifests and allow the compact archive format to coexist.
CREATE TABLE endpoint_cold_archives_v2 (
  object_key TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  resolution_ms INTEGER NOT NULL CHECK (resolution_ms IN (60000, 3600000, 86400000)),
  bucket_from INTEGER NOT NULL CHECK (bucket_from >= 0 AND bucket_from % resolution_ms = 0),
  bucket_to INTEGER NOT NULL CHECK (bucket_to > bucket_from AND bucket_to % resolution_ms = 0),
  content_sha256 TEXT NOT NULL CHECK (
    length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  row_count INTEGER NOT NULL CHECK (row_count > 0),
  uncompressed_bytes INTEGER NOT NULL CHECK (uncompressed_bytes > 0),
  compressed_bytes INTEGER NOT NULL CHECK (compressed_bytes > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version IN (1, 2, 3)),
  completed_at INTEGER NOT NULL CHECK (completed_at >= 0),
  source_removed_at INTEGER CHECK (source_removed_at IS NULL OR source_removed_at >= completed_at),
  UNIQUE (app_id, environment_id, resolution_ms, bucket_from, bucket_to, content_sha256),
  FOREIGN KEY (environment_id, app_id) REFERENCES environments (id, app_id)
);

INSERT INTO endpoint_cold_archives_v2
  (object_key, app_id, environment_id, resolution_ms, bucket_from, bucket_to, content_sha256,
   row_count, uncompressed_bytes, compressed_bytes, schema_version, completed_at, source_removed_at)
SELECT object_key, app_id, environment_id, resolution_ms, bucket_from, bucket_to, content_sha256,
       row_count, uncompressed_bytes, compressed_bytes, schema_version, completed_at, source_removed_at
FROM endpoint_cold_archives;

DROP TABLE endpoint_cold_archives;
ALTER TABLE endpoint_cold_archives_v2 RENAME TO endpoint_cold_archives;

CREATE INDEX idx_endpoint_cold_archives_range
  ON endpoint_cold_archives (app_id, environment_id, resolution_ms, bucket_from, bucket_to);

-- Rebuilding the manifest table drops its operator-installed history guard.
-- Keep existing hold rows and enforce them for all archive formats after the rename.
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
