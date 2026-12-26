-- 192_greenfield_principals (GreenField M1, PROVISIONAL slot -- see the PR
-- body): the portable principal column, expand-only.
--
-- Format frozen by Andrei 2026-12-14 (D02 DESIGN Q6/Q4): gf-principal:<uuidv7>
-- (RFC 9562 UUIDv7, lowercase, strict version/variant nibbles -- the same
-- shape packages/greenfield-identity parsePrincipalId accepts). Principals
-- are minted in application code (mintPrincipalId), never in SQL and never
-- derived from account_id: the node-local account ID may differ after a
-- move, the principal must not.
--
-- Nullable on purpose. Existing rows stay NULL until the idempotent
-- backfill (scripts/backfill-principals.ts, --apply is its own explicit
-- operator go) assigns them; NOT NULL is a later slice, only once a
-- production backfill is proven complete and every writer is known to
-- dual-write. No principal is minted by this migration, no delegation is
-- signed, and no node identity exists behind this column yet: production
-- node keys do not exist, so nothing here can or does assert authority.
--
-- Immutability is enforced in the database, not by convention: once a
-- principal is set it can never change or be cleared, a tombstone can
-- never be moved or cleared, and a row that is (or becomes) deleted with
-- a principal is tombstoned in the same write. The account row itself is
-- retained on deletion (account-data sets status='deleted'), so the
-- UNIQUE constraint keeps a tombstoned principal unrecyclable.

ALTER TABLE greenfield_accounts
  ADD COLUMN principal_id TEXT
    CONSTRAINT greenfield_accounts_principal_id_format
    CHECK (principal_id IS NULL OR principal_id ~ '^gf-principal:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  ADD COLUMN principal_tombstoned_at TIMESTAMPTZ,
  ADD CONSTRAINT greenfield_accounts_principal_id_unique UNIQUE (principal_id),
  ADD CONSTRAINT greenfield_accounts_principal_tombstone_needs_principal
    CHECK (principal_tombstoned_at IS NULL OR principal_id IS NOT NULL);

CREATE FUNCTION greenfield_accounts_principal_immutable() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.principal_id IS NOT NULL AND NEW.principal_id IS DISTINCT FROM OLD.principal_id THEN
      RAISE EXCEPTION 'greenfield principal_id is immutable once assigned'
        USING ERRCODE = 'raise_exception';
    END IF;
    IF OLD.principal_tombstoned_at IS NOT NULL
       AND NEW.principal_tombstoned_at IS DISTINCT FROM OLD.principal_tombstoned_at THEN
      RAISE EXCEPTION 'greenfield principal tombstone is immutable once set'
        USING ERRCODE = 'raise_exception';
    END IF;
  END IF;
  -- Deletion tombstones the principal in the same write, whichever path
  -- deleted the account; a deleted legacy row that the backfill later
  -- assigns a principal to is tombstoned by that assignment too. The
  -- principal itself is retained, never cleared and never recycled.
  IF NEW.status = 'deleted' AND NEW.principal_id IS NOT NULL
     AND NEW.principal_tombstoned_at IS NULL THEN
    NEW.principal_tombstoned_at := NOW();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER greenfield_accounts_principal_immutable
  BEFORE INSERT OR UPDATE ON greenfield_accounts
  FOR EACH ROW EXECUTE FUNCTION greenfield_accounts_principal_immutable();

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '192')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
