-- Migration 115 is forward-only. The care-action rows are the only record
-- of a Personal Moliboo's bonding history: reverting would silently delete
-- the days behind every owner's streaks and bond levels, with no way to
-- re-derive them (the server never trusts a client-supplied date).
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the
-- greenfield_moliboo_care_actions table and independent validation of the
-- result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 115 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
