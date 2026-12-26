DROP TABLE IF EXISTS intelligence_gaia_memories;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '190')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
