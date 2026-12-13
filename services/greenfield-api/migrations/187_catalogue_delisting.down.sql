-- 187 down (provisional number): drop catalogue delisting episodes.
-- Catalogue rows were never modified, so dropping this table relists
-- everything and restores the pre-migration reads exactly.
DROP TABLE IF EXISTS greenfield_catalogue_delistings;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
