-- The first connection keeps the verified business ID. Additional brands have
-- separate ledger namespaces. Disconnection never frees an existing reservation.
CREATE TABLE IF NOT EXISTS dodo_brand_connections (
  connection_id TEXT PRIMARY KEY NOT NULL REFERENCES payment_connections(id),
  business_connection_id TEXT NOT NULL REFERENCES payment_connections(id),
  brand_id TEXT NOT NULL,
  UNIQUE(business_connection_id,brand_id)
);
CREATE TRIGGER IF NOT EXISTS dodo_brand_scope BEFORE INSERT ON dodo_brand_connections
WHEN NOT EXISTS (
  SELECT 1 FROM payment_connections b JOIN payment_connections c
    ON c.workspace_id=b.workspace_id AND c.mode=b.mode
  WHERE b.id=NEW.business_connection_id AND c.id=NEW.connection_id
    AND b.provider='dodo' AND c.provider='dodo'
    AND c.selector=NEW.brand_id AND b.selector!=NEW.brand_id
    AND c.account_id='dodo.'||c.id
    AND NOT EXISTS (SELECT 1 FROM dodo_brand_connections WHERE connection_id=b.id)
    AND NOT EXISTS (SELECT 1 FROM dodo_brand_connections WHERE business_connection_id=c.id)
)
BEGIN SELECT RAISE(ABORT,'invalid Dodo brand scope'); END;
CREATE TRIGGER IF NOT EXISTS dodo_brand_immutable BEFORE UPDATE ON dodo_brand_connections
BEGIN SELECT RAISE(ABORT,'Dodo brand scope immutable'); END;
CREATE TRIGGER IF NOT EXISTS dodo_brand_reserved BEFORE DELETE ON dodo_brand_connections
BEGIN SELECT RAISE(ABORT,'Dodo brand reserved'); END;
