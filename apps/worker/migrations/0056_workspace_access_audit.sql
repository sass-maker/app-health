-- No user names, argument values, credential material or result payloads.
CREATE TABLE IF NOT EXISTS workspace_access_audit (
  sequence INTEGER PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  occurred_at INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('mcp','api','account','change')),
  actor TEXT NOT NULL,
  authority TEXT NOT NULL,
  operation TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('allowed','denied','invalid','failed')),
  app_id TEXT,
  environment_id TEXT,
  day INTEGER,
  slot INTEGER,
  previous_state TEXT,
  next_state TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_access_slot ON workspace_access_audit(workspace_id,day,slot) WHERE day IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_access_history ON workspace_access_audit(workspace_id, occurred_at DESC, sequence DESC);
CREATE INDEX IF NOT EXISTS workspace_access_denials ON workspace_access_audit(workspace_id, occurred_at DESC, sequence DESC) WHERE outcome='denied';
CREATE INDEX IF NOT EXISTS workspace_access_expiry ON workspace_access_audit(occurred_at);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON workspace_access_audit
BEGIN SELECT RAISE(ABORT,'Audit records cannot be updated'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_early_delete BEFORE DELETE ON workspace_access_audit
WHEN OLD.occurred_at > (unixepoch()-2592000)*1000 AND EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Audit records have not expired'); END;
CREATE TRIGGER IF NOT EXISTS audit_workspace_members_insert AFTER INSERT ON workspace_members
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(NEW.workspace_id,unixepoch()*1000,'change','database','system','workspace_members.insert','allowed',NULL,NULL,NULL,NEW.role);
END;
CREATE TRIGGER IF NOT EXISTS audit_workspace_members_update AFTER UPDATE ON workspace_members WHEN OLD.role IS NOT NEW.role
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(NEW.workspace_id,unixepoch()*1000,'change','database','system','workspace_members.update','allowed',NULL,NULL,OLD.role,NEW.role);
END;
CREATE TRIGGER IF NOT EXISTS audit_workspace_members_delete AFTER DELETE ON workspace_members WHEN EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(OLD.workspace_id,unixepoch()*1000,'change','database','system','workspace_members.delete','allowed',NULL,NULL,OLD.role,NULL);
END;
CREATE TRIGGER IF NOT EXISTS audit_workspace_api_tokens_insert AFTER INSERT ON workspace_api_tokens
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(NEW.workspace_id,unixepoch()*1000,'change','database','system','workspace_api_tokens.insert','allowed',NULL,NULL,NULL,CASE WHEN NEW.revoked_at IS NULL THEN NEW.permission ELSE 'revoked' END);
END;
CREATE TRIGGER IF NOT EXISTS audit_workspace_api_tokens_update AFTER UPDATE ON workspace_api_tokens WHEN CASE WHEN OLD.revoked_at IS NULL THEN OLD.permission ELSE 'revoked' END IS NOT CASE WHEN NEW.revoked_at IS NULL THEN NEW.permission ELSE 'revoked' END
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(NEW.workspace_id,unixepoch()*1000,'change','database','system','workspace_api_tokens.update','allowed',NULL,NULL,CASE WHEN OLD.revoked_at IS NULL THEN OLD.permission ELSE 'revoked' END,CASE WHEN NEW.revoked_at IS NULL THEN NEW.permission ELSE 'revoked' END);
END;
CREATE TRIGGER IF NOT EXISTS audit_workspace_api_tokens_delete AFTER DELETE ON workspace_api_tokens WHEN EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(OLD.workspace_id,unixepoch()*1000,'change','database','system','workspace_api_tokens.delete','allowed',NULL,NULL,CASE WHEN OLD.revoked_at IS NULL THEN OLD.permission ELSE 'revoked' END,NULL);
END;
CREATE TRIGGER IF NOT EXISTS audit_analytics_definitions_insert AFTER INSERT ON analytics_definitions
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(NEW.workspace_id,unixepoch()*1000,'change','database','system','analytics_definitions.insert','allowed',NEW.app_id,NEW.environment_id,NULL,NEW.kind);
END;
CREATE TRIGGER IF NOT EXISTS audit_analytics_definitions_update AFTER UPDATE ON analytics_definitions
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(NEW.workspace_id,unixepoch()*1000,'change','database','system','analytics_definitions.update','allowed',NEW.app_id,NEW.environment_id,OLD.kind,NEW.kind);
END;
CREATE TRIGGER IF NOT EXISTS audit_analytics_definitions_delete AFTER DELETE ON analytics_definitions WHEN EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
BEGIN
  INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome,app_id,environment_id,previous_state,next_state)
  VALUES(OLD.workspace_id,unixepoch()*1000,'change','database','system','analytics_definitions.delete','allowed',OLD.app_id,OLD.environment_id,OLD.kind,NULL);
END;
