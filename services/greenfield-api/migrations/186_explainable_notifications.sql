-- 186_explainable_notifications (find 30): explicit priority tiers with a
-- recorded plain-language reason, per-identity user corrections, and a
-- real low-priority digest queue.
--
-- Classification runs in a BEFORE INSERT trigger so every producer is
-- covered and no producer can declare its own tier: the trigger overwrites
-- all priority columns unconditionally. A third-party module therefore
-- cannot self-declare critical/always-interrupt -- that tier exists only
-- when the recipient identity created an explicit rule. There are no
-- behavioural signals: the only inputs are the notification's own
-- type/category/source and the recipient's explicit rules, which are
-- viewable and deletable through the API.
--
-- Tiers: always_interrupt (user-promoted only; Focus/quiet hours and iOS
-- permission still apply at dispatch -- no critical/time-sensitive APNs
-- claim), interrupt (direct mention/reply, security, live), standard
-- (likes/follows/reposts, existing push toggles preserved), digest
-- (modules by default, plus anything the user moved with "less like
-- this"), held (user snooze). An admin_announcement row is the in-app
-- Activity mirror of an operator broadcast whose push admin-sends.ts
-- already enqueued directly ("never a second push"), so it is standard
-- with no digest_due_at and no push of its own, whatever rules exist.
-- The discriminator is the type, not channels: social and live rows
-- also carry channels '["in-app"]', so a channel test would silence
-- the whole digest. Digest/held rows carry
-- digest_due_at; the worker bundles due unread rows per identity into one
-- summary push. Rows created before this migration keep NULL priority:
-- no reason is invented for them after the fact.

ALTER TABLE notifications
  ADD COLUMN priority_tier TEXT CHECK (priority_tier IN ('always_interrupt','interrupt','standard','digest','held')),
  ADD COLUMN priority_reason TEXT CHECK (priority_reason IS NULL OR char_length(priority_reason) BETWEEN 1 AND 300),
  ADD COLUMN priority_scope TEXT CHECK (priority_scope IS NULL OR char_length(priority_scope) BETWEEN 1 AND 300),
  ADD COLUMN digest_due_at TIMESTAMPTZ,
  ADD COLUMN digest_bundled_at TIMESTAMPTZ;

CREATE INDEX notifications_digest_due_idx ON notifications (digest_due_at)
  WHERE digest_due_at IS NOT NULL AND digest_bundled_at IS NULL AND deleted_at IS NULL;

CREATE TABLE notification_priority_rules (
  id TEXT PRIMARY KEY,
  recipient_actor_id TEXT NOT NULL REFERENCES actors(id),
  scope_key TEXT NOT NULL CHECK (char_length(scope_key) BETWEEN 1 AND 300),
  scope_label TEXT NOT NULL CHECK (char_length(btrim(scope_label)) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (action IN ('digest','always_interrupt','snooze')),
  snooze_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((action = 'snooze') = (snooze_until IS NOT NULL)),
  UNIQUE (recipient_actor_id, scope_key)
);

-- The correction scope of a notification. Module sources scope by source,
-- direct social notifications by person + kind (so "less like this" never
-- silences everyone), everything else by category + kind.
CREATE FUNCTION notification_priority_scope(n_type TEXT, n_category TEXT, n_resource_type TEXT, n_actor_id TEXT) RETURNS TEXT AS $$
BEGIN
  IF n_type = 'module_event' OR n_category IN ('module','connector','automation','marketplace','AI') THEN
    RETURN 'module:' || COALESCE(NULLIF(n_resource_type, ''), n_category);
  END IF;
  IF n_actor_id IS NOT NULL AND n_category = 'social' THEN
    RETURN 'actor:' || n_actor_id || ':' || n_type;
  END IF;
  RETURN 'category:' || n_category || ':' || n_type;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Next daily digest instant: 18:00 in the identity's saved push time zone
-- (UTC when none is saved or the zone is unknown to Postgres).
CREATE FUNCTION notification_next_digest_at(recipient TEXT, from_at TIMESTAMPTZ) RETURNS TIMESTAMPTZ AS $$
DECLARE
  tz TEXT;
  local_from TIMESTAMP;
  candidate TIMESTAMP;
BEGIN
  SELECT timezone INTO tz FROM push_notification_preferences WHERE actor_id = recipient;
  IF tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = tz) THEN
    tz := 'UTC';
  END IF;
  local_from := from_at AT TIME ZONE tz;
  candidate := date_trunc('day', local_from) + INTERVAL '18 hours';
  IF candidate <= local_from THEN
    candidate := candidate + INTERVAL '1 day';
  END IF;
  RETURN candidate AT TIME ZONE tz;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE FUNCTION notification_classify_priority() RETURNS TRIGGER AS $$
DECLARE
  scope TEXT;
  rule RECORD;
  at TIMESTAMPTZ;
BEGIN
  at := COALESCE(NEW.created_at, NOW());
  scope := notification_priority_scope(NEW.type, NEW.category, NEW.resource_type, NEW.actor_id);
  -- Unconditional overwrite: whatever a producer wrote into the priority
  -- columns is discarded. Only this function and the recipient's explicit
  -- rules decide the tier.
  NEW.priority_scope := scope;
  NEW.digest_due_at := NULL;
  NEW.digest_bundled_at := NULL;

  -- Admin announcement mirror: the broadcast push was enqueued directly
  -- by admin-sends.ts before this Activity copy was written, so this row
  -- must never push again or join a digest. Checked before the rules, so
  -- even a stored always_interrupt/digest/snooze rule for this scope
  -- cannot resurrect a second push; announcements are switched off with
  -- the existing admin_announcement_enabled preference, and the
  -- correction API refuses rules for them.
  IF NEW.type = 'admin_announcement' THEN
    NEW.priority_tier := 'standard';
    NEW.priority_reason := 'An announcement from Modula, shown in Activity. Announcements are sent separately, so this copy never sends another push or joins your digest. Turn announcements off in notification settings.';
    RETURN NEW;
  END IF;

  SELECT action, snooze_until INTO rule FROM notification_priority_rules
    WHERE recipient_actor_id = NEW.recipient_actor_id AND scope_key = scope
      AND (action <> 'snooze' OR snooze_until > at);

  IF rule.action = 'snooze' THEN
    NEW.priority_tier := 'held';
    NEW.priority_reason := 'Held because you snoozed notifications like this. It joins your digest when the snooze ends.';
    NEW.digest_due_at := rule.snooze_until;
  ELSIF rule.action = 'digest' THEN
    NEW.priority_tier := 'digest';
    NEW.priority_reason := 'In your digest because you asked for fewer notifications like this.';
    NEW.digest_due_at := notification_next_digest_at(NEW.recipient_actor_id, at);
  ELSIF rule.action = 'always_interrupt' THEN
    NEW.priority_tier := 'always_interrupt';
    NEW.priority_reason := 'Interrupts you because you chose Always interrupt for notifications like this. Focus, quiet hours and iOS settings still apply.';
  ELSIF NEW.type = 'module_event' OR NEW.category IN ('module','connector','automation','marketplace','AI') THEN
    NEW.priority_tier := 'digest';
    NEW.priority_reason := 'In your digest because module notifications wait there unless you promote them.';
    NEW.digest_due_at := notification_next_digest_at(NEW.recipient_actor_id, at);
  ELSIF NEW.category = 'security' THEN
    NEW.priority_tier := 'interrupt';
    NEW.priority_reason := 'Interrupts you because it is a security notification.';
  ELSIF NEW.type = 'mention' THEN
    NEW.priority_tier := 'interrupt';
    NEW.priority_reason := 'Interrupts you because someone mentioned you directly.';
  ELSIF NEW.type = 'reply' THEN
    NEW.priority_tier := 'interrupt';
    NEW.priority_reason := 'Interrupts you because someone replied to you directly.';
  ELSIF NEW.type = 'live' THEN
    NEW.priority_tier := 'interrupt';
    NEW.priority_reason := 'Interrupts you because someone you follow is live now, and waiting would miss it.';
  ELSIF NEW.type IN ('like','follow','repost') THEN
    NEW.priority_tier := 'standard';
    NEW.priority_reason := 'A normal notification, below direct mentions and replies. Move it to your digest any time.';
  ELSE
    NEW.priority_tier := 'digest';
    NEW.priority_reason := 'In your digest because it is not time-sensitive.';
    NEW.digest_due_at := notification_next_digest_at(NEW.recipient_actor_id, at);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER notifications_classify_priority
  BEFORE INSERT ON notifications
  FOR EACH ROW EXECUTE FUNCTION notification_classify_priority();

-- Push enqueue honours the recorded tier: digest/held rows never enqueue an
-- immediate push (the worker digest pass bundles them when due), and an
-- interrupting row whose source has no legacy push category -- a promoted
-- module, a security notice -- still pushes as 'system', gated by the
-- master push toggle, quiet hours and Focus at dispatch.
CREATE OR REPLACE FUNCTION push_enqueue_for_notification() RETURNS TRIGGER AS $$
DECLARE
  push_category TEXT;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.read_at IS NOT NULL THEN RETURN NEW; END IF;
  -- Belt and braces with the classifier: an announcement mirror never
  -- enqueues a push, even if its tier is ever changed by hand.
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

REVOKE ALL ON notification_priority_rules FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_priority_rules TO modula_api;
GRANT SELECT ON notification_priority_rules TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
