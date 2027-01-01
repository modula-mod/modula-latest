DROP TABLE IF EXISTS introductions;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '211')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
