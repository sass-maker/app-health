-- One immutable end-of-day snapshot per source and day. Reuse each slot
-- after 31 days, including across delivery gaps. No actor or event data.
CREATE TABLE IF NOT EXISTS daily_product_actions (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  catalog_id TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK(slot BETWEEN 0 AND 30),
  day TEXT NOT NULL,
  total INTEGER NOT NULL CHECK(total BETWEEN 0 AND 1000000),
  PRIMARY KEY(workspace_id, catalog_id, slot)
) WITHOUT ROWID;
