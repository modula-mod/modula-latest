-- 147_creator_monetisation: creator monetisation (P2).
--
-- Payment provider connection (the `payoutsEnabled: false` blocker) +
-- creator subscriptions + one-time tips + gifts on posts and live
-- streams. The creator ledger already exists
-- (greenfield_creator_ledger_entries, migration 063); this migration
-- adds the tables the money flows need and settles through that ledger.
--
-- Money model (all amounts are integer minor units in one currency,
-- USD by default; see src/domains/monetisation/config.ts):
-- - A fan pays the provider (Stripe by default) for a subscription
--   period, a tip, or a gift. The provider payment is the source of
--   truth; the server never invents money.
-- - On the provider's success webhook the server settles: one
--   `earning` ledger entry for the creator's share (creatorShare,
--   default 70% — the YouTube Super Thanks split) with
--   source_reference = the provider payment reference, so the ledger's
--   UNIQUE (source, source_reference) makes settlement idempotent.
--   The platform share is implicit (gross minus earning) and recorded
--   on the source row / in the entry description; no fee ledger entry
--   is written on the creator's account, so the ledger balance is
--   exactly the withdrawable balance.
-- - Tips settle 100% to the creator (X takes 0% — matched as the
--   default; tipPlatformFee is configurable).
-- - A payout request reserves funds immediately: a negative `payout`
--   ledger entry is written in the same transaction as the payout row,
--   under a per-account advisory lock, so the balance can never be
--   double-spent. The payout row starts `requested`; it moves to
--   `paid` only when the provider confirms, or stays `requested`
--   until a payout account is connected (Stripe Connect onboarding is
--   a deploy-time step, not part of this migration).
-- - No virtual Coins layer in v1: gifts are priced directly in minor
--   currency units. A Coins -> Diamonds conversion is a follow-up.
--
-- Subscriptions are Stripe Billing subscriptions (one live
-- subscription per fan -> creator, enforced by a partial unique
-- index). Renewals arrive as invoice.payment_succeeded webhooks.
--
-- Gifts on live streams resolve against P1's `live_streams` table
-- (P1's live-streaming migration, host_actor_id + status). This migration does NOT
-- create that table: if P1 has not landed, the stream-gift route
-- answers CAPABILITY_DISABLED until it has.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables loses subscriptions, tips, gifts
-- and payout requests (the ledger itself is untouched — money history
-- is append-only); the down migration drops them and the chain falls
-- back to 146.
--
-- Atlas: R-creator-profiles / R-creator-gift-catalogue /
-- R-creator-subscriptions / R-creator-tips / R-creator-gifts /
-- R-creator-payouts in tools/decentralisation-atlas/classifications.mjs.

-- Creator monetisation profile: one row per account that turned
-- monetisation on. stripe_account_id is the Stripe Connect account
-- payouts go to (NULL until the creator connects one).
CREATE TABLE greenfield_creator_profiles (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  stripe_account_id TEXT CHECK (stripe_account_id IS NULL OR length(stripe_account_id) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Gift catalogue: public, seeded with the v1 defaults (prices are
-- configurable business decisions — see the service config).
CREATE TABLE greenfield_creator_gift_catalogue (
  gift_id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9-]{1,39}$'),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  price_minor BIGINT NOT NULL CHECK (price_minor > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO greenfield_creator_gift_catalogue (gift_id, code, name, price_minor, currency, sort_order) VALUES
  ('gift-rose', 'rose', 'Rose', 100, 'USD', 1),
  ('gift-heart', 'heart', 'Heart', 200, 'USD', 2),
  ('gift-coffee', 'coffee', 'Coffee', 300, 'USD', 3),
  ('gift-star', 'star', 'Star', 1000, 'USD', 4),
  ('gift-crown', 'crown', 'Crown', 5000, 'USD', 5),
  ('gift-diamond', 'diamond', 'Diamond', 10000, 'USD', 6);

-- Monthly creator subscriptions (Stripe Billing). One live
-- subscription per fan -> creator.
CREATE TABLE greenfield_creator_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  fan_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  creator_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  tier_id TEXT NOT NULL CHECK (length(tier_id) BETWEEN 1 AND 40),
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment', 'active', 'cancelling', 'cancelled', 'past_due')),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 40),
  provider_reference TEXT,
  provider_customer_reference TEXT,
  provider_price_reference TEXT,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (fan_account_id <> creator_account_id)
);

CREATE UNIQUE INDEX greenfield_creator_subscriptions_live_idx
  ON greenfield_creator_subscriptions (fan_account_id, creator_account_id)
  WHERE status IN ('pending_payment', 'active', 'cancelling', 'past_due');

CREATE INDEX greenfield_creator_subscriptions_creator_idx
  ON greenfield_creator_subscriptions (creator_account_id, status, created_at DESC);

CREATE INDEX greenfield_creator_subscriptions_fan_idx
  ON greenfield_creator_subscriptions (fan_account_id, status, created_at DESC);

-- One-time tips. A tip settles 100% to the creator by default.
CREATE TABLE greenfield_creator_tips (
  tip_id TEXT PRIMARY KEY,
  sender_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  creator_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  message TEXT CHECK (message IS NULL OR char_length(message) BETWEEN 1 AND 280),
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment', 'settled', 'failed', 'refunded')),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 40),
  provider_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (sender_account_id <> creator_account_id)
);

CREATE INDEX greenfield_creator_tips_creator_idx
  ON greenfield_creator_tips (creator_account_id, created_at DESC);

CREATE INDEX greenfield_creator_tips_sender_idx
  ON greenfield_creator_tips (sender_account_id, created_at DESC);

CREATE INDEX greenfield_creator_tips_provider_idx
  ON greenfield_creator_tips (provider_reference)
  WHERE provider_reference IS NOT NULL;

-- Gifts sent on a post or a live stream. amount_minor is the gross
-- fan payment (price x quantity); the creator's share is settled
-- into the ledger on the provider webhook.
CREATE TABLE greenfield_creator_gifts (
  gift_id TEXT PRIMARY KEY,
  sender_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  creator_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  catalogue_gift_id TEXT NOT NULL REFERENCES greenfield_creator_gift_catalogue(gift_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('post', 'live_stream')),
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 200),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 10),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment', 'settled', 'failed', 'refunded')),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 40),
  provider_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (sender_account_id <> creator_account_id)
);

CREATE INDEX greenfield_creator_gifts_target_idx
  ON greenfield_creator_gifts (target_kind, target_id, created_at DESC);

CREATE INDEX greenfield_creator_gifts_creator_idx
  ON greenfield_creator_gifts (creator_account_id, created_at DESC);

CREATE INDEX greenfield_creator_gifts_provider_idx
  ON greenfield_creator_gifts (provider_reference)
  WHERE provider_reference IS NOT NULL;

-- Payout requests. Funds are reserved in the ledger (negative
-- `payout` entry) in the same transaction that creates the row, so a
-- request can never overdraw. state moves requested -> processing ->
-- paid (provider-confirmed) or failed (funds returned by a
-- compensating `adjustment` ledger entry).
CREATE TABLE greenfield_creator_payouts (
  payout_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  state TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested', 'processing', 'paid', 'failed')),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 40),
  provider_reference TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_creator_payouts_account_idx
  ON greenfield_creator_payouts (account_id, state, requested_at DESC);

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('creator.subscription-created', 'creatorSubscription', 'internal', 'guarded-idempotent'),
    ('creator.subscription-cancelled', 'creatorSubscription', 'internal', 'guarded-idempotent'),
    ('creator.tip-settled', 'creatorTip', 'private', 'safe-idempotent'),
    ('creator.gift-sent', 'creatorGift', 'internal', 'guarded-idempotent'),
    ('creator.gift-settled', 'creatorGift', 'internal', 'guarded-idempotent'),
    ('creator.payout-requested', 'creatorPayout', 'private', 'safe-idempotent'),
    ('creator.payout-completed', 'creatorPayout', 'private', 'safe-idempotent')
)
INSERT INTO greenfield_event_schema_registry (
  event_type, event_version, owner, aggregate_type, json_schema,
  compatibility_policy, retention_policy, data_classification,
  permitted_subscribers, replay_policy, lifecycle_state, created_at, updated_at
)
SELECT
  event_type,
  '1.0.0',
  'monetisation',
  aggregate_type,
  jsonb_build_object(
    '$schema', 'https://json-schema.org/draft/2020-12/schema',
    'type', 'object',
    'additionalProperties', true,
    'description', event_type || ' payload'
  ),
  'backward-compatible-additive',
  'standard-social-retention',
  classification,
  CASE WHEN classification = 'private'
    THEN '["greenfield.audit","greenfield.notifications","greenfield.analytics"]'::jsonb
    ELSE '["greenfield.audit","greenfield.search","greenfield.notifications","greenfield.analytics"]'::jsonb
  END,
  replay_policy,
  'active',
  NOW(),
  NOW()
FROM registry
ON CONFLICT (event_type, event_version) DO UPDATE SET
  owner = EXCLUDED.owner,
  aggregate_type = EXCLUDED.aggregate_type,
  json_schema = EXCLUDED.json_schema,
  compatibility_policy = EXCLUDED.compatibility_policy,
  retention_policy = EXCLUDED.retention_policy,
  data_classification = EXCLUDED.data_classification,
  permitted_subscribers = EXCLUDED.permitted_subscribers,
  replay_policy = EXCLUDED.replay_policy,
  lifecycle_state = EXCLUDED.lifecycle_state,
  updated_at = NOW();

REVOKE ALL ON greenfield_creator_profiles FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_creator_profiles TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_creator_profiles TO modula_api;

REVOKE ALL ON greenfield_creator_gift_catalogue FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_creator_gift_catalogue TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_creator_gift_catalogue TO modula_api;

REVOKE ALL ON greenfield_creator_subscriptions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_creator_subscriptions TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_creator_subscriptions TO modula_api;

REVOKE ALL ON greenfield_creator_tips FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_creator_tips TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_creator_tips TO modula_api;

REVOKE ALL ON greenfield_creator_gifts FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_creator_gifts TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_creator_gifts TO modula_api;

REVOKE ALL ON greenfield_creator_payouts FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_creator_payouts TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_creator_payouts TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '147')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
