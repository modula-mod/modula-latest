-- Migration 187 is forward-only. The claim registry is the record that a
-- Genesis seed and exact DNA were ever issued, including tombstones for
-- deleted accounts: dropping it would destroy the "ever" in never issuing
-- the same Moliboo twice, and the traits of deleted beings cannot be
-- reconstructed to rebuild it.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 187 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
