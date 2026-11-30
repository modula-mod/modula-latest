-- 122_mail_welcome_template (down)
--
-- This migration is forward-only. Reverting would narrow the
-- greenfield_mail_jobs template_id CHECK back to a set that excludes
-- 'welcome', orphaning every welcome mail job queued for newly verified
-- accounts and destroying the record of which welcome emails were owed.
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the affected
-- rows and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 122 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
