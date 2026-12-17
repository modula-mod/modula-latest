-- PROVISIONAL 188 down (finds 495/497). Drops reveal state and placements;
-- note records and their legacy data.folderId are untouched.
DROP TABLE IF EXISTS greenfield_vault_note_placements;
DROP TABLE IF EXISTS greenfield_gubic_hint_reveals;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
