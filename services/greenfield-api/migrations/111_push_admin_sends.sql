-- 111_push_admin_sends
--
-- Admin-composed notifications for the native iOS app (APNs): one row per
-- send, linked from the push_deliveries it enqueued via admin_send_id.
-- The send itself never bypasses preferences or quiet hours: delivery is
-- still gated at dispatch time by runPushPass, exactly like every other
-- push. The admin send endpoint only decides the audience and enqueues
-- through the existing enqueuePush path (category 'system').
--
-- content_hash is SHA-256 hex of title + '\n' + body + '\n' + (deep_link ?? ''),
-- computed by the API service, so the audit trail can prove what was sent
-- without storing the message text in audit_events.

CREATE TABLE push_admin_sends (
  id TEXT PRIMARY KEY,
  sender_actor_id TEXT NOT NULL REFERENCES actors(id),
  sender_account_id TEXT NOT NULL,
  sender_handle TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  deep_link TEXT CHECK (deep_link IS NULL OR (deep_link LIKE 'modula://%' AND char_length(deep_link) <= 500)),
  audience_type TEXT NOT NULL CHECK (audience_type IN ('all', 'accounts')),
  audience JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(audience) = 'object'),
  audience_count INTEGER NOT NULL DEFAULT 0 CHECK (audience_count >= 0),
  enqueued_count INTEGER NOT NULL DEFAULT 0 CHECK (enqueued_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX push_admin_sends_created_at_idx ON push_admin_sends(created_at DESC);

ALTER TABLE push_deliveries ADD COLUMN admin_send_id TEXT REFERENCES push_admin_sends(id);
CREATE INDEX push_deliveries_admin_send_idx ON push_deliveries(admin_send_id) WHERE admin_send_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON push_admin_sends TO modula_api, modula_worker;
GRANT SELECT ON push_admin_sends TO modula_backup;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '111')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
