-- 120_notification_rules (down)
--
-- The migration is forward-only because reverting would drop the
-- notification_rules table and the notification_rule_fires audit trail after
-- nudges may already have been delivered to devices. An automated downgrade
-- would silently destroy the audit trail for notifications users received.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 120 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
