-- Rollback for 174_pqxdh_kem_prekey: drop the KEM key id and signature
-- columns and restore schema version 173. The kem_public column from
-- migration 165 is untouched.

ALTER TABLE e2ee_device_keys
  DROP COLUMN IF EXISTS kem_signature,
  DROP COLUMN IF EXISTS kem_key_id;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '173')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
