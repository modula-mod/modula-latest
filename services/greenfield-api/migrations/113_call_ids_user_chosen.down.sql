-- 113_call_ids_user_chosen (down)
--
-- The migration is forward-only: reverting would drop the released_at
-- cooldown after revoked codes were given a 30-day release date, and the
-- narrowed 8-digit CHECK would fail on any database where a user-chosen
-- 4-10 digit code already exists. A downgrade requires a separately
-- reviewed forward migration and an explicit maintenance procedure.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 113 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
