DROP TABLE IF EXISTS intelligence_taught_trials;
DROP TABLE IF EXISTS intelligence_taught_revisions;
DROP TABLE IF EXISTS intelligence_taught_routines;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
