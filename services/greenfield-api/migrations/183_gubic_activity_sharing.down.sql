-- Rollback for 182_gubic_activity_sharing: drop the sharing choice and
-- restore schema version 182. Play sessions, library items and
-- achievement unlocks (082) are untouched; without the table every
-- identity is private again, which is the pre-182 behaviour.

DROP TABLE IF EXISTS greenfield_gubic_activity_sharing;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '182')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
