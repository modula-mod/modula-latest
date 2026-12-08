-- Rollback for 164_profile_tabs: drop the profile tabs store and restore
-- schema version 163 (the profile-assemblies migration precedes this one
-- in merge order).

DROP TABLE IF EXISTS greenfield_profile_tabs;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '163')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
