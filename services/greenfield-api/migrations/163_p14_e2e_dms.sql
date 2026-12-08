-- 163_p14_e2e_dms: P14 end-to-end encrypted DMs (design P14-E2E-DESIGN.md).
--
-- Server becomes an opaque relay (design section 6): it stores and forwards
-- ciphertext only. There is deliberately NO plaintext body/subject column on
-- e2ee_envelopes and no private-key column anywhere: the key server holds
-- public material only (section 5.3), and no server-side key backup exists
-- (section 5.5). The only plaintext in this migration lives in
-- e2ee_disclosures, which is the reporter's own voluntarily disclosed
-- content under section 10.2 (user-consented disclosure), kept in the
-- reports store, never in the relay tables.

ALTER TABLE greenfield_conversations
  ADD COLUMN encryption TEXT NOT NULL DEFAULT 'plaintext'
  CHECK (encryption IN ('plaintext', 'e2ee'));

CREATE TABLE e2ee_device_keys (
  device_key_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  device_id TEXT NOT NULL,
  identity_key_public TEXT NOT NULL,
  identity_signing_public TEXT NOT NULL,
  signed_prekey_id INTEGER NOT NULL,
  signed_prekey_public TEXT NOT NULL,
  signed_prekey_signature TEXT NOT NULL,
  kem_public TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (actor_id, device_id)
);
CREATE INDEX e2ee_device_keys_actor_idx ON e2ee_device_keys(actor_id);

CREATE TABLE e2ee_one_time_prekeys (
  device_key_id TEXT NOT NULL REFERENCES e2ee_device_keys(device_key_id) ON DELETE CASCADE,
  key_id INTEGER NOT NULL,
  public_key TEXT NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (device_key_id, key_id)
);
CREATE INDEX e2ee_one_time_prekeys_available_idx ON e2ee_one_time_prekeys(device_key_id) WHERE consumed_at IS NULL;

CREATE TABLE e2ee_envelopes (
  envelope_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES greenfield_conversations(conversation_id) ON DELETE CASCADE,
  sender_actor_id TEXT NOT NULL REFERENCES actors(id),
  sender_device_id TEXT NOT NULL,
  recipient_actor_id TEXT NOT NULL REFERENCES actors(id),
  content_type TEXT NOT NULL CHECK (content_type IN ('message', 'reaction', 'receipt', 'edit', 'delete', 'screenshot-alert', 'timer-change')),
  ciphertext TEXT NOT NULL,
  ephemeral_public TEXT,
  target_envelope_id TEXT,
  disappearing_seconds INTEGER CHECK (disappearing_seconds IS NULL OR disappearing_seconds IN (300, 3600, 86400, 604800)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ
);
CREATE INDEX e2ee_envelopes_recipient_idx ON e2ee_envelopes(recipient_actor_id, created_at, envelope_id);
CREATE INDEX e2ee_envelopes_conversation_idx ON e2ee_envelopes(conversation_id, created_at, envelope_id);
CREATE INDEX e2ee_envelopes_expiry_idx ON e2ee_envelopes(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE e2ee_tombstones (
  envelope_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  deleted_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX e2ee_tombstones_conversation_idx ON e2ee_tombstones(conversation_id, deleted_at);

CREATE TABLE e2ee_disclosures (
  disclosure_id TEXT PRIMARY KEY,
  reporter_actor_id TEXT NOT NULL REFERENCES actors(id),
  reported_actor_id TEXT NOT NULL REFERENCES actors(id),
  conversation_id TEXT NOT NULL,
  disclosed_messages JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX e2ee_disclosures_reported_idx ON e2ee_disclosures(reported_actor_id, created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON e2ee_device_keys, e2ee_one_time_prekeys, e2ee_envelopes, e2ee_tombstones, e2ee_disclosures TO modula_api, modula_worker;
GRANT SELECT ON e2ee_device_keys, e2ee_one_time_prekeys, e2ee_envelopes, e2ee_tombstones, e2ee_disclosures TO modula_backup;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '163')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
