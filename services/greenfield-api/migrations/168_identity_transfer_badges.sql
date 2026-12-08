-- 168_identity_transfer_badges: Identity Ownership Transfer + Profile Badges
-- (design ~/workspace/identity-transfer/DESIGN.md sections 2-7).
--
-- An identity is an actor; its owner is actors.account_id. A transfer is a
-- change of that one column plus the denormalised owner copy on
-- greenfield_broadcast_channels, recorded as a deed row in
-- greenfield_identity_transfers: pending -> accepted | declined |
-- cancelled | expired (72h TTL, a named constant in the service code).
-- Only secondary identities transfer: the primary personal identity
-- (actor-<accountId>) and kind='service' actors never do, so personal DMs,
-- the account's Moliboo, premium and verification (all account-keyed) can
-- never move with a sold identity. The completed deed row is immutable and
-- stores the itemised moved_summary plus the explicit not_moved list
-- (verification status, signing authorizations, account-keyed items).
--
-- Signing authorizations are NEVER touched by this programme: they are
-- personal to an account and are named in the deed's not_moved list.
--
-- Publisher ownership (design section 5a): greenfield_publisher_owners
-- gains owner_type 'IDENTITY' with a nullable actor_id FK, so a publisher
-- can be registered to an identity and follow it when the identity is
-- sold. Existing ACCOUNT / ORGANISATION rows are untouched.
--
-- Badges (design section 7) are actor-keyed identity facts, distinct from
-- the P19 verification tiers (account-keyed, in src/premium/badges.ts):
-- greenfield_badge_definitions seeds the v1 set (influencer + ceo earned;
-- founder + builder granted) and greenfield_identity_badges holds one
-- active row per (subject_actor_id, badge_id); revocation is a state flip
-- with a reason, never a delete.
--
-- No sequences. Atlas: R-identity-transfers, R-badge-definitions and
-- R-identity-badges (account-private / non-replicable) in
-- tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_identity_transfers (
  transfer_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  from_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  to_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  summary JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(summary) = 'object'),
  moved_summary JSONB CHECK (moved_summary IS NULL OR jsonb_typeof(moved_summary) = 'object'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK (from_account_id <> to_account_id)
);

-- One pending transfer per identity at a time (design section 4).
CREATE UNIQUE INDEX greenfield_identity_transfers_one_pending_per_identity
  ON greenfield_identity_transfers (actor_id) WHERE state = 'pending';
CREATE INDEX greenfield_identity_transfers_from_idx
  ON greenfield_identity_transfers (from_account_id, created_at DESC);
CREATE INDEX greenfield_identity_transfers_to_idx
  ON greenfield_identity_transfers (to_account_id, created_at DESC);
CREATE INDEX greenfield_identity_transfers_actor_idx
  ON greenfield_identity_transfers (actor_id, created_at DESC);

CREATE TABLE greenfield_badge_definitions (
  badge_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  icon TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('granted', 'earned')),
  criteria JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(criteria) = 'object'),
  description TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO greenfield_badge_definitions (badge_id, label, icon, kind, criteria, description) VALUES
  ('influencer', 'Influencer', 'influencer_star', 'earned',
   '{"metric": "followers", "awardAt": 10000, "revokeBelow": 9000}'::jsonb,
   'Earned by an identity with at least 10,000 followers; revoked when followers fall below 9,000.'),
  ('ceo', 'CEO', 'ceo_briefcase', 'earned',
   '{"requires": "verified_organisation_identity"}'::jsonb,
   'Earned by the owner of an organisation identity whose account holds an active organisation verification.'),
  ('founder', 'Founder', 'founder_seal', 'granted', '{}'::jsonb,
   'Granted by a platform operator to the founding accounts.'),
  ('builder', 'Builder', 'builder_hammer', 'granted', '{}'::jsonb,
   'Granted by the Builder Programme grantors to enrolled builders.')
ON CONFLICT (badge_id) DO NOTHING;

CREATE TABLE greenfield_identity_badges (
  badge_row_id TEXT PRIMARY KEY,
  subject_actor_id TEXT NOT NULL REFERENCES actors(id),
  badge_id TEXT NOT NULL REFERENCES greenfield_badge_definitions(badge_id),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  source TEXT NOT NULL CHECK (source IN ('grant', 'earned')),
  basis_actor_id TEXT REFERENCES actors(id),
  granted_by_account_id TEXT REFERENCES greenfield_accounts(account_id),
  evidence JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(evidence) = 'object'),
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One active badge row per (subject, badge); revoked rows are the audit trail.
CREATE UNIQUE INDEX greenfield_identity_badges_one_active
  ON greenfield_identity_badges (subject_actor_id, badge_id) WHERE state = 'active';
CREATE INDEX greenfield_identity_badges_subject_idx
  ON greenfield_identity_badges (subject_actor_id, state);
CREATE INDEX greenfield_identity_badges_basis_idx
  ON greenfield_identity_badges (basis_actor_id) WHERE basis_actor_id IS NOT NULL;

-- Section 5a: a publisher may be owned by an identity (an actor). Exactly
-- one owner column is set per owner_type; existing rows keep their shape.
ALTER TABLE greenfield_publisher_owners
  ADD COLUMN actor_id TEXT REFERENCES actors(id) ON DELETE CASCADE;
-- Drop the two original CHECK constraints (the owner-shape CHECK and the
-- owner_type IN-list) by discovery, so the migration does not depend on
-- their auto-generated names.
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'greenfield_publisher_owners'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%owner_type%'
  LOOP
    EXECUTE format('ALTER TABLE greenfield_publisher_owners DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE greenfield_publisher_owners
  ADD CONSTRAINT greenfield_publisher_owners_owner_type_check
  CHECK (owner_type IN ('ACCOUNT', 'ORGANISATION', 'IDENTITY'));
ALTER TABLE greenfield_publisher_owners
  ADD CONSTRAINT greenfield_publisher_owners_owner_shape_check CHECK (
    (owner_type = 'ACCOUNT' AND account_id IS NOT NULL AND organisation_id IS NULL AND actor_id IS NULL) OR
    (owner_type = 'ORGANISATION' AND organisation_id IS NOT NULL AND account_id IS NULL AND actor_id IS NULL) OR
    (owner_type = 'IDENTITY' AND actor_id IS NOT NULL AND account_id IS NULL AND organisation_id IS NULL));
CREATE INDEX greenfield_publisher_owners_actor_idx
  ON greenfield_publisher_owners (actor_id) WHERE actor_id IS NOT NULL;

REVOKE ALL ON greenfield_identity_transfers, greenfield_badge_definitions, greenfield_identity_badges FROM PUBLIC, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_identity_transfers, greenfield_identity_badges TO modula_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_badge_definitions TO modula_api;
GRANT SELECT ON greenfield_identity_transfers, greenfield_badge_definitions, greenfield_identity_badges TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '168')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
