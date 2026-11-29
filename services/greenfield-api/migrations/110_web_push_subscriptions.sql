-- Web Push subscriptions (W3C Push API, VAPID): one row per (actor, browser
-- endpoint). The worker delivers push_deliveries rows to active
-- subscriptions alongside APNs device tokens (one queue, two senders).
-- Additive only: no existing table is altered.
--
-- The endpoint is the push service URL the browser's PushManager returned
-- (e.g. https://fcm.googleapis.com/fcm/send/... or the Mozilla autopush
-- endpoint). p256dh/auth are the browser-generated encryption keys,
-- base64url-encoded; they are needed only to encrypt outgoing messages and
-- are never returned by the API.
--
-- A subscription is disabled (never deleted) when the push service answers
-- 404/410, when the user unsubscribes, or when it is re-assigned to another
-- account after the browser re-subscribes. Disabled rows keep their
-- endpoint so a later re-subscribe can re-enable the same row.

CREATE TABLE web_push_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  endpoint TEXT NOT NULL UNIQUE
    CHECK (char_length(endpoint) BETWEEN 1 AND 2000 AND endpoint LIKE 'https://%'),
  p256dh TEXT NOT NULL CHECK (char_length(p256dh) BETWEEN 1 AND 200),
  auth TEXT NOT NULL CHECK (char_length(auth) BETWEEN 1 AND 100),
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  disabled_at TIMESTAMPTZ,
  disabled_reason TEXT
);

CREATE INDEX web_push_subscriptions_actor_active_idx
  ON web_push_subscriptions(actor_id) WHERE disabled_at IS NULL;

-- The 080 enqueue trigger only fanned out to actors with an APNs device.
-- Web Push recipients are covered the same way: an actor with an active web
-- subscription gets push_deliveries rows enqueued, and the worker decides
-- per row which channels (APNs and/or Web Push) actually deliver.
CREATE OR REPLACE FUNCTION push_enqueue_for_notification() RETURNS TRIGGER AS $$
DECLARE
  push_category TEXT;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.read_at IS NOT NULL THEN RETURN NEW; END IF;
  push_category := push_category_for_notification(NEW.type, NEW.resource_type, NEW.category, NEW.body);
  IF push_category IS NULL THEN RETURN NEW; END IF;
  -- Only fan out to actors that have at least one registered device or an
  -- active web push subscription.
  IF NOT EXISTS (SELECT 1 FROM push_device_tokens t WHERE t.actor_id = NEW.recipient_actor_id AND t.disabled_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM web_push_subscriptions s WHERE s.actor_id = NEW.recipient_actor_id AND s.disabled_at IS NULL) THEN
    RETURN NEW;
  END IF;
  INSERT INTO push_deliveries (id, recipient_actor_id, notification_id, category, actor_id, body, thread_id, data)
  VALUES (
    gen_random_uuid()::text, NEW.recipient_actor_id, NEW.id, push_category, NEW.actor_id, NEW.body,
    COALESCE(NEW.dedupe_key, push_category || ':' || COALESCE(NEW.resource_id, NEW.id)),
    jsonb_build_object('notificationId', NEW.id, 'type', NEW.type, 'resourceType', NEW.resource_type, 'resourceId', NEW.resource_id)
  )
  ON CONFLICT (notification_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

GRANT SELECT, INSERT, UPDATE, DELETE ON web_push_subscriptions TO modula_api, modula_worker;
GRANT SELECT ON web_push_subscriptions TO modula_backup;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '110')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
