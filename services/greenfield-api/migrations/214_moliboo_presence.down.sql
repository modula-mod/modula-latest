REVOKE SELECT (account_id, domain, state) ON moliboo_doors FROM modula_worker;
ALTER TABLE greenfield_module_permission_states DROP COLUMN IF EXISTS last_used_at;
DROP TABLE IF EXISTS greenfield_moliboo_dictionary_entries;
DROP TABLE IF EXISTS greenfield_moliboo_communication_passport;
DROP TABLE IF EXISTS greenfield_moliboo_presence_state;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '213')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
