-- 188_notification_tray (find 488, PROVISIONAL number: several open
-- branches carry a provisional 188; renumber at merge in landing
-- order): a short-lived recently-cleared and snoozed tray in Modula's
-- own notification centre.
--
-- Clearing a row stamps dismissed_at; the API deletes cleared rows
-- after 24 hours (on the recipient's next list or tray read) rather
-- than keeping a quiet archive, and turning history off deletes the
-- stored rows in the same request and makes future dismissals delete
-- at once. snoozed_until holds one row out of the list until its
-- time; it is distinct from the find-30 source rule, which holds
-- future notifications like it. Snoozed rows are active, not history,
-- so history off does not delete them. Rows that predate this
-- migration keep NULLs: nothing is invented for them. No claim is
-- made over notifications outside Modula.

ALTER TABLE notifications
  ADD COLUMN dismissed_at TIMESTAMPTZ,
  ADD COLUMN snoozed_until TIMESTAMPTZ;

CREATE INDEX notifications_tray_idx
  ON notifications (recipient_actor_id, dismissed_at, snoozed_until)
  WHERE deleted_at IS NULL AND (dismissed_at IS NOT NULL OR snoozed_until IS NOT NULL);

CREATE TABLE notification_tray_preferences (
  recipient_actor_id TEXT PRIMARY KEY REFERENCES actors(id),
  history_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON notification_tray_preferences FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_tray_preferences TO modula_api;
GRANT SELECT ON notification_tray_preferences TO modula_worker, modula_backup;
-- Cleared rows are hard-deleted by the API (deleted means gone, body and
-- deep link included); modula_api held no DELETE on notifications before.
GRANT DELETE ON notifications TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
