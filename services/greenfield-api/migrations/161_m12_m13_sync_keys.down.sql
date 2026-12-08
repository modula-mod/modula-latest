-- Rollback for 161: drops the mascot-progress sync store and the collection
-- idempotency key. Any mascot progress synced only to the server is lost on
-- rollback; clients keep their on-device copy, which remains the fallback.
DROP TABLE IF EXISTS greenfield_mascot_progress;
DROP INDEX IF EXISTS greenfield_saved_collections_owner_idempotency_unique;
ALTER TABLE greenfield_saved_collections DROP COLUMN IF EXISTS idempotency_key;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '160')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
