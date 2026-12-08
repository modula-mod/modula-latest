-- Rollback for 168_identity_transfer_badges: drop the transfer deed and
-- badge tables, restore greenfield_publisher_owners to its migration-047
-- shape (owner_type ACCOUNT/ORGANISATION, exactly one of account_id /
-- organisation_id), and restore schema version 167. IDENTITY-owned
-- publisher rows cannot be represented in the old shape and are removed
-- first (they exist only if section 5a was used).

DELETE FROM greenfield_publisher_owners WHERE owner_type = 'IDENTITY';

ALTER TABLE greenfield_publisher_owners DROP CONSTRAINT greenfield_publisher_owners_owner_shape_check;
ALTER TABLE greenfield_publisher_owners DROP CONSTRAINT greenfield_publisher_owners_owner_type_check;
DROP INDEX IF EXISTS greenfield_publisher_owners_actor_idx;
ALTER TABLE greenfield_publisher_owners DROP COLUMN actor_id;
ALTER TABLE greenfield_publisher_owners
  ADD CONSTRAINT greenfield_publisher_owners_owner_type_check
  CHECK (owner_type IN ('ACCOUNT', 'ORGANISATION'));
ALTER TABLE greenfield_publisher_owners
  ADD CONSTRAINT greenfield_publisher_owners_check CHECK (
    (owner_type = 'ACCOUNT' AND account_id IS NOT NULL AND organisation_id IS NULL) OR
    (owner_type = 'ORGANISATION' AND organisation_id IS NOT NULL AND account_id IS NULL));

DROP TABLE IF EXISTS greenfield_identity_badges;
DROP TABLE IF EXISTS greenfield_badge_definitions;
DROP TABLE IF EXISTS greenfield_identity_transfers;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '167')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
