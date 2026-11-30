-- Migration 118 is forward-only. Dropping profiles.public_likes would
-- silently discard every owner's public-likes opt-in choice, which cannot
-- be re-derived, and the replies/likes shelves are already advertised on
-- public profiles.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the profiles
-- table and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 118 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
