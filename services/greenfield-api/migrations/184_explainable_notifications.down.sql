-- 184 down: restore the migration-110 push enqueue function and drop the
-- priority classification, rules and digest columns.

CREATE OR REPLACE FUNCTION push_enqueue_for_notification() RETURNS TRIGGER AS $$
DECLARE
  push_category TEXT;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.read_at IS NOT NULL THEN RETURN NEW; END IF;
  push_category := push_category_for_notification(NEW.type, NEW.resource_type, NEW.category, NEW.body);
  IF push_category IS NULL THEN RETURN NEW; END IF;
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

DROP TRIGGER IF EXISTS notifications_classify_priority ON notifications;
DROP FUNCTION IF EXISTS notification_classify_priority();
DROP FUNCTION IF EXISTS notification_next_digest_at(TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS notification_priority_scope(TEXT, TEXT, TEXT, TEXT);
DROP TABLE IF EXISTS notification_priority_rules;
ALTER TABLE notifications
  DROP COLUMN IF EXISTS digest_bundled_at,
  DROP COLUMN IF EXISTS digest_due_at,
  DROP COLUMN IF EXISTS priority_scope,
  DROP COLUMN IF EXISTS priority_reason,
  DROP COLUMN IF EXISTS priority_tier;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '183')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
