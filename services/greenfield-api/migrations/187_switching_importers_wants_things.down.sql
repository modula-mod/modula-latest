-- 187 down: drop the SWITCHING slice whole. Imported records, wants and
-- thing histories go with it; this is a schema rollback, not an undo.
DROP TABLE IF EXISTS greenfield_thing_transfer_offers;
DROP TABLE IF EXISTS greenfield_thing_history;
DROP FUNCTION IF EXISTS greenfield_thing_history_append_only();
DROP TABLE IF EXISTS greenfield_things;
DROP TABLE IF EXISTS greenfield_want_joins;
DROP TABLE IF EXISTS greenfield_wants;
DROP TABLE IF EXISTS greenfield_imported_records;
DROP TABLE IF EXISTS greenfield_import_batches;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
