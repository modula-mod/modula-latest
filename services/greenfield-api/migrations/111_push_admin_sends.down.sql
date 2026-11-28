-- 111_push_admin_sends (down)
--
-- The migration is forward-only because reverting would drop the
-- push_admin_sends table and the admin_send_id link after admin sends may
-- already have been delivered to devices. An automated downgrade would
-- silently destroy the audit trail for notifications users received and
-- leave push_deliveries rows pointing at sends the registry no longer knows.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 111 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
