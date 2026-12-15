-- 188 down (provisional numbering): drop only the three tables this
-- migration created.
DROP TABLE IF EXISTS greenfield_gubic_playtime_submissions;
DROP TABLE IF EXISTS greenfield_device_compatibility_tests;
DROP TABLE IF EXISTS forge_diagnostic_runs;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
