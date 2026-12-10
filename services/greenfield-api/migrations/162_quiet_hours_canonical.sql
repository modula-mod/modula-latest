-- 162_quiet_hours_canonical: Quiet Hours unification (flaw-hunt H10 / no-fakes D-D1).
--
-- Canonical store: push_notification_preferences (Store B) — the store push
-- delivery already enforces (worker push/dispatch.ts reads its
-- quiet_hours_* columns). The notification_preferences.quiet_hours JSONB
-- (Store A) drove only digest holding (worker digests) and the native
-- badge mirror, so the two stores could disagree about the same window.
--
-- Recorded migration rule: prefer B where its row was ever explicitly
-- written — B carries a version counter, and every explicit PATCH through
-- PushPreferencesService bumps it past the default 1, while rows created
-- implicitly (device registration seeding, a bare GET) stay at version 1.
-- Where B was never explicitly written (version <= 1, or no B row at all)
-- and A holds a non-empty window, copy A's window into B.
--
-- Sanitisation mirrors the write-path validation: a non-boolean enabled,
-- a malformed start/end, or a timezone that is not a real IANA name (checked
-- against pg_timezone_names, the same set PushPreferencesService's Intl
-- validation accepts) falls back to the default (false / 22:00 / 07:00 /
-- UTC) instead of aborting the migration or copying a zone consumers would
-- silently evaluate as UTC.
--
-- After the copy, Store A's column is cleared so no stale second copy can
-- be read again: the API composes the notification-preferences DTO's
-- quietHours from B, a PATCH of quietHours on either endpoint writes B,
-- and the digest worker reads B. The column itself stays (dropping it is
-- a later cleanup once no deployed build reads it).

INSERT INTO push_notification_preferences
  (actor_id, quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone)
SELECT
  np.actor_id,
  CASE WHEN jsonb_typeof(np.quiet_hours -> 'enabled') = 'boolean'
       THEN (np.quiet_hours ->> 'enabled')::boolean ELSE false END,
  CASE WHEN np.quiet_hours ->> 'start' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
       THEN np.quiet_hours ->> 'start' ELSE '22:00' END,
  CASE WHEN np.quiet_hours ->> 'end' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
       THEN np.quiet_hours ->> 'end' ELSE '07:00' END,
  CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = np.quiet_hours ->> 'timezone')
       THEN np.quiet_hours ->> 'timezone' ELSE 'UTC' END
FROM notification_preferences np
WHERE jsonb_typeof(np.quiet_hours) = 'object'
  AND np.quiet_hours <> '{}'::jsonb
ON CONFLICT (actor_id) DO UPDATE SET
  quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
  quiet_hours_start = EXCLUDED.quiet_hours_start,
  quiet_hours_end = EXCLUDED.quiet_hours_end,
  timezone = EXCLUDED.timezone,
  updated_at = NOW()
WHERE push_notification_preferences.version <= 1;

UPDATE notification_preferences
SET quiet_hours = '{}'::jsonb
WHERE jsonb_typeof(quiet_hours) = 'object'
  AND quiet_hours <> '{}'::jsonb;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '162')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
