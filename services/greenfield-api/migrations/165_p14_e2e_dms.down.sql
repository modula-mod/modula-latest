-- Rollback for 165_p14_e2e_dms: drop the P14 E2E relay and key-server
-- tables and the conversation encryption marker, restoring schema 164.
-- Ciphertext and public key material are discarded with the tables; no
-- plaintext message content exists in them to preserve.

DROP TABLE IF EXISTS e2ee_disclosures;
DROP TABLE IF EXISTS e2ee_tombstones;
DROP TABLE IF EXISTS e2ee_envelopes;
DROP TABLE IF EXISTS e2ee_one_time_prekeys;
DROP TABLE IF EXISTS e2ee_device_keys;

ALTER TABLE greenfield_conversations DROP COLUMN IF EXISTS encryption;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '164')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
