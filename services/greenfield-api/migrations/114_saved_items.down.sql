-- Migration 114 is forward-only. The saved-items table holds users' own
-- saved references: reverting would silently delete saves that cannot be
-- re-derived (there is no other record of what a user saved), with no way
-- to restore them.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the saved-items
-- table and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 114 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
