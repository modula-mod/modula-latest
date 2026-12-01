-- 122_inmail_data_model (down)
--
-- This migration is forward-only. Reverting would drop the mail-message
-- sidecar and sync-state tables (destroying the import record, threading
-- roots and poll cursors for every imported external message), drop the
-- sender columns from greenfield_conversation_messages (orphaning every
-- external message's sender and every send-as delivery status), and narrow
-- the greenfield_mail_jobs template_id CHECK back to a set that excludes
-- 'inmail-send' (orphaning every queued send-as job). External mail state
-- is production data: an automated downgrade would destroy it with no way
-- to restore it. A downgrade requires a separately reviewed forward
-- migration and an explicit maintenance procedure with a complete backup
-- of the affected rows and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 122 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
