-- 158_p19_verification_tiers_trusted_verifiers: P19 verification tiers +
-- Trusted Verifiers.
--
-- Bluesky Trusted Verifiers model: approved organisations verify accounts
-- directly (the organisation's own account carries the scalloped badge) plus
-- a paid verified tier with impersonation monitoring (Meta Verified model).
--
-- Deliberate boundary, carried over from migration 076 ("Verification is
-- independent and cannot be purchased"): the paid tier NEVER writes
-- greenfield_verification_statuses. It lives in its own subscription table
-- and is projected as a separate paidVerification badge. Paid-tier billing
-- is intentionally absent here: enrolment fails closed until the P2 creator
-- monetisation billing provider is wired into the VerifiedBillingProvider
-- seam (src/premium/verified-billing.ts). No second billing path is built.

CREATE TABLE greenfield_trusted_verifier_orgs (
  org_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{2,79}$'),
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  website TEXT CHECK (website IS NULL OR char_length(website) BETWEEN 1 AND 255),
  scope_types TEXT[] NOT NULL DEFAULT '{}'::text[],
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'suspended', 'revoked')),
  created_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  reviewer_actor_id TEXT REFERENCES actors(id),
  review_reason TEXT CHECK (review_reason IS NULL OR char_length(review_reason) <= 1000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (scope_types <@ ARRAY['person', 'notable_person', 'organization', 'public_body', 'official_module_developer']::text[]),
  CHECK (cardinality(scope_types) BETWEEN 1 AND 5)
);

CREATE UNIQUE INDEX greenfield_trusted_verifier_orgs_slug_idx
  ON greenfield_trusted_verifier_orgs(slug) WHERE status <> 'revoked';

CREATE UNIQUE INDEX greenfield_trusted_verifier_orgs_owner_idx
  ON greenfield_trusted_verifier_orgs(owner_account_id) WHERE status IN ('pending', 'active', 'suspended');

CREATE TABLE greenfield_trusted_verifier_members (
  org_id TEXT NOT NULL REFERENCES greenfield_trusted_verifier_orgs(org_id),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'verifier')),
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  added_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, account_id)
);

CREATE TABLE greenfield_trusted_verifications (
  verification_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES greenfield_trusted_verifier_orgs(org_id),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  verification_type TEXT NOT NULL CHECK (verification_type IN ('person', 'notable_person', 'organization', 'public_body', 'official_module_developer')),
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked', 'expired')),
  granted_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  evidence_note TEXT CHECK (evidence_note IS NULL OR char_length(evidence_note) <= 1000),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT CHECK (revoke_reason IS NULL OR char_length(revoke_reason) <= 1000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at IS NULL OR expires_at > granted_at),
  CHECK ((state = 'revoked' AND revoked_at IS NOT NULL) OR state <> 'revoked')
);

CREATE UNIQUE INDEX greenfield_trusted_verifications_one_active_idx
  ON greenfield_trusted_verifications(account_id) WHERE state = 'active';

CREATE INDEX greenfield_trusted_verifications_org_idx
  ON greenfield_trusted_verifications(org_id, granted_at DESC);

-- Paid verified tier subscriptions. Separate from Premium memberships on
-- purpose: the premium catalogue tiers are asserted exactly by tests and
-- the paid verified badge must never be confused with identity verification.
CREATE TABLE greenfield_verified_tier_subscriptions (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id),
  status TEXT NOT NULL CHECK (status IN ('active', 'grace', 'expired', 'revoked', 'cancelled')),
  entitlement_source TEXT NOT NULL CHECK (entitlement_source IN ('qa_fixture', 'billing_provider', 'promotion')),
  provider TEXT NOT NULL CHECK (provider IN ('qa_fixture', 'p2_stripe') OR provider LIKE 'p2_%'),
  provider_reference_hash TEXT CHECK (provider_reference_hash IS NULL OR char_length(provider_reference_hash) = 64),
  effective_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at IS NULL OR expires_at > effective_at)
);

CREATE UNIQUE INDEX greenfield_verified_tier_provider_reference_idx
  ON greenfield_verified_tier_subscriptions(provider_reference_hash)
  WHERE provider_reference_hash IS NOT NULL;

CREATE TABLE greenfield_verification_impersonation_reports (
  report_id TEXT PRIMARY KEY,
  reporter_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  impersonated_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  suspect_account_id TEXT REFERENCES greenfield_accounts(account_id),
  suspect_handle TEXT NOT NULL CHECK (char_length(suspect_handle) BETWEEN 1 AND 80),
  statement TEXT NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 1000),
  state TEXT NOT NULL CHECK (state IN ('open', 'dismissed', 'confirmed')),
  reviewer_actor_id TEXT REFERENCES actors(id),
  review_reason TEXT CHECK (review_reason IS NULL OR char_length(review_reason) <= 1000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_verification_impersonation_reports_target_idx
  ON greenfield_verification_impersonation_reports(impersonated_account_id, created_at DESC);

CREATE TABLE greenfield_verification_impersonation_alerts (
  alert_id TEXT PRIMARY KEY,
  verified_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  suspect_account_id TEXT REFERENCES greenfield_accounts(account_id),
  suspect_handle TEXT NOT NULL CHECK (char_length(suspect_handle) BETWEEN 1 AND 80),
  signal TEXT NOT NULL CHECK (signal IN ('handle_similarity', 'display_name_match', 'report')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  state TEXT NOT NULL CHECK (state IN ('open', 'dismissed', 'confirmed')),
  report_id TEXT REFERENCES greenfield_verification_impersonation_reports(report_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolved_by_actor_id TEXT REFERENCES actors(id),
  resolve_reason TEXT CHECK (resolve_reason IS NULL OR char_length(resolve_reason) <= 1000),
  CHECK ((state = 'open' AND resolved_at IS NULL) OR state <> 'open')
);

CREATE INDEX greenfield_verification_impersonation_alerts_owner_idx
  ON greenfield_verification_impersonation_alerts(verified_account_id, created_at DESC);

CREATE UNIQUE INDEX greenfield_verification_impersonation_alerts_open_dedupe_idx
  ON greenfield_verification_impersonation_alerts(verified_account_id, suspect_handle, signal)
  WHERE state = 'open';

-- Provenance for verified statuses: application review (existing) or a
-- trusted-verifier grant. The paid tier never sets these columns.
ALTER TABLE greenfield_verification_statuses
  ADD COLUMN verified_via TEXT CHECK (verified_via IS NULL OR verified_via IN ('application', 'trusted_verifier')),
  ADD COLUMN verified_by_org_id TEXT REFERENCES greenfield_trusted_verifier_orgs(org_id);

-- Runtime role privileges (148/149 pattern): the API reads and writes
-- these tables; the worker and backup roles read them. Without this
-- block the P10 SELECT-coverage test fails on the new tables.
REVOKE ALL ON greenfield_trusted_verifier_orgs FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_trusted_verifier_orgs TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_trusted_verifier_orgs TO modula_api;

REVOKE ALL ON greenfield_trusted_verifier_members FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_trusted_verifier_members TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_trusted_verifier_members TO modula_api;

REVOKE ALL ON greenfield_trusted_verifications FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_trusted_verifications TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_trusted_verifications TO modula_api;

REVOKE ALL ON greenfield_verified_tier_subscriptions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_verified_tier_subscriptions TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_verified_tier_subscriptions TO modula_api;

REVOKE ALL ON greenfield_verification_impersonation_reports FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_verification_impersonation_reports TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_verification_impersonation_reports TO modula_api;

REVOKE ALL ON greenfield_verification_impersonation_alerts FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_verification_impersonation_alerts TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_verification_impersonation_alerts TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '158')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
