-- One explicitly selected, owner-paired device per workspace. Only the latest
-- bounded status-only report is kept; disabling or revoking removes access.
CREATE TABLE workspace_device_mcp_health (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  publisher_id TEXT UNIQUE NOT NULL REFERENCES catalog_publishers(id) ON DELETE CASCADE,
  enabled_at INTEGER NOT NULL,
  consent_epoch TEXT NOT NULL UNIQUE,
  checked_at INTEGER,
  received_at INTEGER,
  rows_json TEXT CHECK (rows_json IS NULL OR (length(rows_json) <= 2048 AND json_valid(rows_json) AND json_type(rows_json) = 'array')),
  CHECK ((checked_at IS NULL) = (received_at IS NULL)),
  CHECK ((checked_at IS NULL) = (rows_json IS NULL))
);
