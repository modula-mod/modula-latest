DROP TABLE IF EXISTS greenfield_identity_embed_tokens;
DROP TABLE IF EXISTS greenfield_public_identity_settings;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
