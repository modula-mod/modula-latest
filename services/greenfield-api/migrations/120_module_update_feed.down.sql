-- Migration 120 is forward-only. The update-feed read markers are per-account
-- user state (which "what's new" entries the account has seen): reverting
-- would silently delete read state that cannot be re-derived (the server
-- cannot know which entries the account had already read), with no way to
-- restore it.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the
-- greenfield_module_update_feed_reads table and independent validation of
-- the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 120 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
