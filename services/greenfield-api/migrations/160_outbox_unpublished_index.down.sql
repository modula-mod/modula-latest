-- modula:migrate no-transaction
-- Rollback for 160: drops the outbox drain partial index without blocking
-- writes to outbox_events, and restores schema version 159. The drain
-- falls back to the pre-160 sequential scan; no data is touched.
DROP INDEX CONCURRENTLY IF EXISTS outbox_events_unpublished_idx;
INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '159')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
