CREATE TABLE workspace_fleet_metric_summaries (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  generated_at INTEGER NOT NULL,
  projects_json TEXT NOT NULL CHECK (json_valid(projects_json) AND json_type(projects_json) = 'array')
);
