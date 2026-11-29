-- Migration 112 is forward-only. The Marketplace registry holds permanent
-- adoption, certificate, provenance and ownership records: reverting would
-- destroy adopted Moliboos, numbered limited-edition copies, certificates
-- and transfer history, with no way to re-derive the same registry IDs.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure with a complete backup of the Marketplace
-- registry and independent validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 112 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
