-- The expiry sweep reads a bounded prefix in insertion order. Receipt lookup
-- and retry isolation continue to use the composite primary key.
DROP INDEX IF EXISTS idx_endpoint_receipts_expiry;
