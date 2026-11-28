-- The migration is forward-only because approved learning state is user
-- data: an automated downgrade would destroy proposals the user approved,
-- applied memories, persona guidance, tuning and filed dataset candidates.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 104 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
