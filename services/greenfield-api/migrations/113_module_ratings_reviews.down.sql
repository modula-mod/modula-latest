-- Migration 113 is forward-only. Reviews are user-authored content: reverting
-- would silently delete ratings and review text that cannot be re-derived,
-- with no way to restore them.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the
-- greenfield_module_reviews table and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 113 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
