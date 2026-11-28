-- Reverse 110: drop the web push subscription store and restore the 080
-- enqueue trigger (APNs devices only). Browsers keep their subscriptions
-- locally, so a re-subscribe after the rollback re-creates the rows; no
-- push_deliveries row references a subscription by foreign key.
--
-- NOTE: the schema_version below is '100' because 099-100 (Genesis) are
-- in main and 110 follows them on this branch. When migrations 101-109
-- land and this branch is rebased, the version must move to '109' (the
-- same re-tip the boundary tests need).

DROP TABLE IF EXISTS web_push_subscriptions;

CREATE OR REPLACE FUNCTION push_enqueue_for_notification() RETURNS TRIGGER AS $$
DECLARE
  push_category TEXT;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.read_at IS NOT NULL THEN RETURN NEW; END IF;
  push_category := push_category_for_notification(NEW.type, NEW.resource_type, NEW.category, NEW.body);
  IF push_category IS NULL THEN RETURN NEW; END IF;
  -- Only fan out to actors that have at least one registered device.
  IF NOT EXISTS (SELECT 1 FROM push_device_tokens t WHERE t.actor_id = NEW.recipient_actor_id AND t.disabled_at IS NULL) THEN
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

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '100')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
