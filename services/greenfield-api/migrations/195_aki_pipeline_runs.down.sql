DROP TABLE IF EXISTS intelligence_aki_pipeline_runs;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '194')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
