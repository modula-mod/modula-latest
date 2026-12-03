-- The migration is forward-only because reverting would discard Foundry
-- provenance, evaluation evidence, and review packs (including the R7
-- backfill). Use an explicitly reviewed fail-closed procedure
-- (backup/restore) instead of an automated downgrade.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 134 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
