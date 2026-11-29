-- 107_forge_codegen_publish (down)
--
-- The migration is forward-only. Forge drafts and reviews are governance
-- evidence: a published release's audit trail points at the approval row
-- that authorized it, and a downgrade would drop those rows while keeping
-- the releases they authorized. An automated downgrade must not delete
-- approval history.
--
-- A downgrade requires a separately reviewed forward migration and an
-- explicit maintenance procedure which disables Forge publish, backs up
-- all draft/review history, and independently proves no published release
-- depends on the dropped rows.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 107 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
