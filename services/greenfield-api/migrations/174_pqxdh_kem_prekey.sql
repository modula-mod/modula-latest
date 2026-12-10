-- 174_pqxdh_kem_prekey: PQXDH S1 (design PQXDH-DESIGN.md section 3.2).
-- The KEM prekey becomes a real, signed, structured key: the existing
-- kem_public column gains its key id and its Ed25519 signature.
-- Both columns are nullable; a NULL pair means the device has no KEM
-- prekey (a v1-only device). No new tables.

ALTER TABLE e2ee_device_keys
  ADD COLUMN kem_key_id INTEGER,
  ADD COLUMN kem_signature TEXT;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '174')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
