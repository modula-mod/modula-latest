-- 109_search_test_account_marker (down)
--
-- The migration is forward-only because reverting would drop the
-- is_test_account marker after the two acceptance-fixture accounts have
-- been marked, silently re-exposing test data in Universal Search. The
-- marker flags are production data: an automated downgrade would destroy
-- them with no record of which accounts were marked. A downgrade requires
-- a separately reviewed forward migration.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 109 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
