-- 158_p19_verification_tiers_trusted_verifiers (down)
--
-- Drops every P19 table and the verification-status provenance columns.
-- Refuses silently dropping live data is NOT the point here: a rollback is
-- only safe on a database with no trusted-verifier orgs, paid-tier
-- subscriptions, impersonation reports or alerts; drop them first if any
-- exist. The statements below drop the tables outright, matching the
-- forward-only rollback convention of the other migrations. The provenance
-- columns go first: greenfield_verification_statuses references the orgs
-- table, so dropping the orgs table before the columns would fail.

ALTER TABLE greenfield_verification_statuses
  DROP COLUMN IF EXISTS verified_by_org_id,
  DROP COLUMN IF EXISTS verified_via;

DROP TABLE IF EXISTS greenfield_verification_impersonation_alerts;
DROP TABLE IF EXISTS greenfield_verification_impersonation_reports;
DROP TABLE IF EXISTS greenfield_verified_tier_subscriptions;
DROP TABLE IF EXISTS greenfield_trusted_verifications;
DROP TABLE IF EXISTS greenfield_trusted_verifier_members;
DROP TABLE IF EXISTS greenfield_trusted_verifier_orgs;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '157')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
