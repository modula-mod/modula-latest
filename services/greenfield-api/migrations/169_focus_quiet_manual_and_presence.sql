-- 169_focus_quiet_manual_and_presence: tab-bar Focus wiring (slices S2a + S2b).
--
-- S2a — Do Not Disturb as a manual activation of the canonical Quiet Hours
-- store (push_notification_preferences, unified by migration 162). Two
-- columns on that one store, no second store: the manual form is an
-- active-now flag with an optional end instant (NULL = until turned off).
-- Push dispatch (worker push/dispatch.ts) and the digest worker
-- (worker digests) read these columns through the same effective
-- predicate they use for the scheduled window, so a manual activation
-- defers pushes and holds digests identically to a window, and an expired
-- end restores normal delivery without any cleanup job.
--
-- S2b — Focus presence state on greenfield_actor_presence (the presence
-- layer's own row, migration 089): focus_masked is Invisible (other
-- accounts read the actor as offline on every presence surface, typing
-- included; the actor's own delivery, sending and reads are untouched),
-- focus_idle_pinned pins the Idle readout while the actor would otherwise
-- read online. There is deliberately no derived-idle column: the layer
-- has no inactivity signal to derive from (last_active_at is refreshed
-- by the automatic 25s socket heartbeat).

ALTER TABLE push_notification_preferences
  ADD COLUMN quiet_hours_manual_active BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN quiet_hours_manual_until TIMESTAMPTZ;

ALTER TABLE greenfield_actor_presence
  ADD COLUMN focus_masked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN focus_idle_pinned BOOLEAN NOT NULL DEFAULT false;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '169')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
