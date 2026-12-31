-- 207_notification_tray (find 488). Recently cleared and snoozed notifications.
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
-- Only purge dismissed items for this recipient. Neither the clock nor
-- the retention policy can be supplied by the caller. A concurrent restore
-- rechecks the predicate when the notification row is locked.
REVOKE DELETE ON public.notifications FROM modula_api;
CREATE FUNCTION public.greenfield_purge_notification_tray(recipient text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH removed AS (
    DELETE FROM public.notifications n
     WHERE n.recipient_actor_id = $1 AND n.deleted_at IS NULL
       AND n.dismissed_at IS NOT NULL
       AND (n.dismissed_at <= CURRENT_TIMESTAMP - INTERVAL '24 hours'
         OR EXISTS (SELECT 1 FROM public.notification_tray_preferences p
                     WHERE p.recipient_actor_id = $1 AND NOT p.history_enabled))
     RETURNING n.id
  )
  DELETE FROM public.push_deliveries d USING removed
   WHERE d.notification_id = removed.id AND d.recipient_actor_id = $1
$$;
REVOKE ALL ON FUNCTION public.greenfield_purge_notification_tray(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.greenfield_purge_notification_tray(text) TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '207')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
