-- 129_designer_organisation_role
--
-- Builder Programme step 5: add the DESIGNER organisation role (PLAN.md
-- §2.2/§3 step 5). The membership role CHECK in migration 047 lists the
-- five original roles; widen it to the six-role set. No data changes: the
-- constraint is only widened, so no existing row can violate it.

ALTER TABLE greenfield_developer_organisation_memberships DROP CONSTRAINT greenfield_developer_organisation_memberships_role_check;
ALTER TABLE greenfield_developer_organisation_memberships ADD CONSTRAINT greenfield_developer_organisation_memberships_role_check
  CHECK (role IN ('OWNER','ADMIN','DESIGNER','DEVELOPER','RELEASE_MANAGER','VIEWER'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '129')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
