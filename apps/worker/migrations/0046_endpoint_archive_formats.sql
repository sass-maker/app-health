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
