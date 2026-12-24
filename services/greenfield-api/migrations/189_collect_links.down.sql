DROP TABLE IF EXISTS greenfield_collect_submissions;
DROP TABLE IF EXISTS greenfield_collect_links;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
