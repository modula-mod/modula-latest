-- Rollback for 163_m163_profile_assemblies: drop the assembly-profile store
-- and the active-profile binding, and restore schema version 162. Assembly
-- profiles are user data created after this migration; dropping the tables
-- discards them (there is no earlier store to restore them into).

DROP TABLE IF EXISTS greenfield_active_assembly_profile;
DROP TABLE IF EXISTS greenfield_profile_assemblies;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '162')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
