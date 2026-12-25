-- Only an unassigned schema can be reversed. Hold the lock through the
-- column drop so registration or backfill cannot race this check.
LOCK TABLE greenfield_accounts IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM greenfield_accounts
    WHERE principal_id IS NOT NULL OR principal_tombstoned_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Cannot remove assigned or tombstoned principals';
  END IF;
END $$;

DROP TRIGGER IF EXISTS greenfield_accounts_principal_immutable ON greenfield_accounts;
DROP FUNCTION IF EXISTS greenfield_accounts_principal_immutable();
ALTER TABLE greenfield_accounts
  DROP COLUMN IF EXISTS principal_tombstoned_at,
  DROP COLUMN IF EXISTS principal_id;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '190')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
