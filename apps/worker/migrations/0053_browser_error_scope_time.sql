-- Owner dashboard: seek directly to each production environment's newest
-- browser errors. No additional index entries on normal traffic or server logs.
CREATE INDEX IF NOT EXISTS idx_browser_error_scope_time
 ON log_events(app_id,environment_id,timestamp DESC)
 WHERE level='error' AND source='browser';
