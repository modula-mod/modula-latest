-- A fresh Child is empty. Readiness refuses seed_version=none, and the only
-- repo seed is preview demo profiles, which a real node must never load.
-- Record the honest state instead: no accounts, profiles or content.
INSERT INTO schema_metadata (key, value, updated_at)
VALUES ('seed_version', 'empty-child-1', NOW())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
WHERE schema_metadata.value = 'none';
