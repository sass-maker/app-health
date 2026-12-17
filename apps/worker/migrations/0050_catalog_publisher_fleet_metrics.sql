ALTER TABLE catalog_publishers ADD COLUMN fleet_metrics_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (fleet_metrics_enabled IN (0, 1));
