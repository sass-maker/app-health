-- One reservation per private source. A failed read remains unknown until the next day.
CREATE TABLE IF NOT EXISTS private_daily_reads (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  product TEXT NOT NULL CHECK(product IN ('fleet-social','domain-inbox')),
  day TEXT NOT NULL,
  PRIMARY KEY(workspace_id, product)
) WITHOUT ROWID;
