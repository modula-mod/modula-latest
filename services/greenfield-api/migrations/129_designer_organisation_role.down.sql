-- 129_designer_organisation_role (down)
--
-- Restores the five-role CHECK from migration 047 and schema version 128.
-- A live DESIGNER membership blocks the downgrade (the restored CHECK
-- rejects it) — by design: dropping a live DESIGNER row must be an
-- explicit operator decision, not a silent rewrite.

ALTER TABLE greenfield_developer_organisation_memberships DROP CONSTRAINT greenfield_developer_organisation_memberships_role_check;
ALTER TABLE greenfield_developer_organisation_memberships ADD CONSTRAINT greenfield_developer_organisation_memberships_role_check
  CHECK (role IN ('OWNER','ADMIN','DEVELOPER','RELEASE_MANAGER','VIEWER'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '128')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
