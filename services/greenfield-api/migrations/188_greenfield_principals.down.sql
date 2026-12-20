-- 188 down: drop the principal columns and their immutability trigger.
-- WARNING: this destroys every assigned principal. It is a schema-cycle
-- reversal for disposable databases, never an operator rollback once real
-- principals exist -- a principal that was ever assigned must never be
-- re-minted differently for the same account.

DROP TRIGGER IF EXISTS greenfield_accounts_principal_immutable ON greenfield_accounts;
DROP FUNCTION IF EXISTS greenfield_accounts_principal_immutable();
ALTER TABLE greenfield_accounts
  DROP COLUMN IF EXISTS principal_tombstoned_at,
  DROP COLUMN IF EXISTS principal_id;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
