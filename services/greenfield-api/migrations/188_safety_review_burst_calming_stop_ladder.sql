-- 188 provisional (finds 471/472/478; renumber at merge if another 188
-- lands first).
--
-- 471 Identity Safety Review: receipts for an emergency sharing reset or a
-- selective revoke. The reset itself revokes rows in the tables the runtime
-- already enforces (module record shares, the latest module permission
-- review, connector connections/credentials, invoice share links, Gubic
-- activity sharing, intelligence autonomy grants, other sessions); this
-- table only records what stopped and what honestly remains. There is no
-- live-location sharing, identity-card link or personal API key table in
-- this schema, so none is claimed.
--
-- 472 Burst calming: opt-in per identity, Modula's own push sending only.
-- Enforced in push_enqueue_for_notification so every notification producer
-- is covered. Only the classifier's 'standard' tier can coalesce;
-- interrupt (mention/reply/security/live) and always_interrupt always go
-- through individually, digest/held never enqueue an immediate push, and
-- calls are not notifications at all. The notification row itself is
-- untouched, so Activity/inbox stays complete. The summary keeps the
-- original push category, so dispatch preference, quiet-hours and Focus
-- Do Not Disturb deferral apply exactly as for an individual push. No OS
-- notification control is claimed.
--
-- 478 Moliboo stop ladder: a durable per-account dispatch pause checked
-- fresh before start/approve/execute and again in the tool-execute port,
-- plus an append-only control-event record. Approvals are never weakened:
-- pausing blocks dispatch, it does not approve, expire or bypass anything.

CREATE TABLE safety_review_receipts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  kind TEXT NOT NULL CHECK (kind IN ('emergency_reset','selective_revoke')),
  stopped JSONB NOT NULL CHECK (jsonb_typeof(stopped) = 'object'),
  remains JSONB NOT NULL CHECK (jsonb_typeof(remains) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX safety_review_receipts_account_idx
  ON safety_review_receipts(account_id, created_at DESC);

CREATE TABLE notification_burst_calming (
  recipient_actor_id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  -- Set when the person ends calming early: the same burst must not
  -- immediately re-trigger on the next notification.
  suppressed_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notification_burst_windows (
  recipient_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  summary_delivery_id TEXT NOT NULL REFERENCES push_deliveries(id) ON DELETE CASCADE,
  coalesced_count INTEGER NOT NULL CHECK (coalesced_count >= 1),
  window_ends_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (recipient_actor_id, category)
);

CREATE TABLE intelligence_dispatch_control (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  paused_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE intelligence_control_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES intelligence_missions(mission_id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('steer','answer_now','pause_everything','resume_everything')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_control_events_account_idx
  ON intelligence_control_events(account_id, created_at DESC);

-- Migration-185 enqueue, plus the burst branch. Threshold: 3 individual
-- standard-tier pushes of one category inside 10 minutes; the next ones
-- coalesce into one summary due at the end of a 10-minute window.
CREATE OR REPLACE FUNCTION push_enqueue_for_notification() RETURNS TRIGGER AS $$
DECLARE
  push_category TEXT;
  calming RECORD;
  burst RECORD;
  recent INTEGER;
  summary_id TEXT;
  at TIMESTAMPTZ := NOW();
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.read_at IS NOT NULL THEN RETURN NEW; END IF;
  IF NEW.type = 'admin_announcement' THEN RETURN NEW; END IF;
  IF NEW.priority_tier IN ('digest','held') THEN RETURN NEW; END IF;
  push_category := push_category_for_notification(NEW.type, NEW.resource_type, NEW.category, NEW.body);
  IF push_category IS NULL AND NEW.priority_tier IN ('interrupt','always_interrupt') THEN
    push_category := 'system';
  END IF;
  IF push_category IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM push_device_tokens t WHERE t.actor_id = NEW.recipient_actor_id AND t.disabled_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM web_push_subscriptions s WHERE s.actor_id = NEW.recipient_actor_id AND s.disabled_at IS NULL) THEN
    RETURN NEW;
  END IF;

  IF NEW.priority_tier = 'standard' THEN
    SELECT enabled, suppressed_until INTO calming FROM notification_burst_calming
      WHERE recipient_actor_id = NEW.recipient_actor_id;
    IF calming.enabled AND (calming.suppressed_until IS NULL OR calming.suppressed_until <= at) THEN
      -- Serialise one identity+category so two concurrent producers cannot
      -- both open a window or both pass the threshold.
      PERFORM pg_advisory_xact_lock(hashtext('burst:' || NEW.recipient_actor_id || ':' || push_category));
      DELETE FROM notification_burst_windows w
        WHERE w.recipient_actor_id = NEW.recipient_actor_id AND w.category = push_category
          AND (w.window_ends_at <= at
               OR NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.id = w.summary_delivery_id AND d.status = 'queued'));
      SELECT * INTO burst FROM notification_burst_windows
        WHERE recipient_actor_id = NEW.recipient_actor_id AND category = push_category;
      IF burst.summary_delivery_id IS NULL THEN
        SELECT count(*) INTO recent FROM push_deliveries
          WHERE recipient_actor_id = NEW.recipient_actor_id AND category = push_category
            AND created_at > at - INTERVAL '10 minutes'
            AND COALESCE(data->>'kind', '') <> 'notification-burst-summary'
            AND status IN ('queued','sending','sent');
        IF recent >= 3 THEN
          summary_id := gen_random_uuid()::text;
          INSERT INTO push_deliveries (id, recipient_actor_id, notification_id, category, actor_id, title, body, deep_link, thread_id, data, next_attempt_at)
          VALUES (summary_id, NEW.recipient_actor_id, NULL, push_category, NULL, 'Bursts calmed',
            '1 more ' || push_category || ' notification while bursts are calmed. Activity has them all.',
            'modula://activity', 'burst:' || push_category,
            jsonb_build_object('kind', 'notification-burst-summary', 'count', 1),
            at + INTERVAL '10 minutes');
          INSERT INTO notification_burst_windows (recipient_actor_id, category, summary_delivery_id, coalesced_count, window_ends_at, updated_at)
          VALUES (NEW.recipient_actor_id, push_category, summary_id, 1, at + INTERVAL '10 minutes', at);
          RETURN NEW;
        END IF;
      ELSE
        UPDATE notification_burst_windows
          SET coalesced_count = coalesced_count + 1, updated_at = at
          WHERE recipient_actor_id = NEW.recipient_actor_id AND category = push_category
          RETURNING coalesced_count, summary_delivery_id INTO burst.coalesced_count, burst.summary_delivery_id;
        UPDATE push_deliveries
          SET body = burst.coalesced_count || ' more ' || push_category || ' notifications while bursts are calmed. Activity has them all.',
              data = jsonb_build_object('kind', 'notification-burst-summary', 'count', burst.coalesced_count),
              updated_at = at
          WHERE id = burst.summary_delivery_id AND status = 'queued';
        RETURN NEW;
      END IF;
    END IF;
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

REVOKE ALL ON safety_review_receipts, notification_burst_calming,
  notification_burst_windows, intelligence_dispatch_control,
  intelligence_control_events FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON safety_review_receipts,
  notification_burst_calming, notification_burst_windows,
  intelligence_dispatch_control, intelligence_control_events TO modula_api;
-- The worker is a notification producer too, so the enqueue trigger runs
-- with its rights when it inserts a notification.
GRANT SELECT ON notification_burst_calming TO modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_burst_windows TO modula_worker;
GRANT SELECT ON safety_review_receipts, notification_burst_calming,
  notification_burst_windows, intelligence_dispatch_control,
  intelligence_control_events TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
