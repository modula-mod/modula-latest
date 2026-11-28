-- Migration 108 is forward-only. The Nodus backup tables hold users' only
-- off-device copies of their Nodus memory and conversations: reverting
-- would silently delete encrypted backups that cannot be re-derived (the
-- server never holds the key), with no way to restore them.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the Nodus
-- backup tables and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 108 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
