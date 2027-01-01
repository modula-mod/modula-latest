-- 188 PROVISIONAL (finds 602/603): many draft slices claim 188; the fenced
-- tip stays 187_founder_signing_approval and this must be renumbered in
-- landing order. No fenced pin is touched.
--
-- 602: voluntary join/leave reasons tied to a real creator subscription
-- row (147). Reason code only, no free text, so nothing identifying is
-- collected. One answer per subscription per kind.
-- 603: organiser policy and history for atomic self-service moves between
-- free community events (086). Community events carry no price, ticket or
-- check-in, so no payment/refund state is invented here.

CREATE TABLE greenfield_creator_subscription_surveys (
  survey_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES greenfield_creator_subscriptions(subscription_id) ON DELETE CASCADE,
  fan_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  creator_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  tier_id TEXT NOT NULL CHECK (length(tier_id) BETWEEN 1 AND 40),
  kind TEXT NOT NULL CHECK (kind IN ('join','leave')),
  reason_code TEXT NOT NULL CHECK (reason_code IN (
    'content','community','support_creator','exclusive_posts','recommendation',
    'price','not_using','content_changed','too_much','other'
  )),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT greenfield_creator_subscription_surveys_once UNIQUE (subscription_id, kind)
);
CREATE INDEX greenfield_creator_subscription_surveys_creator_idx
  ON greenfield_creator_subscription_surveys (creator_account_id, kind, created_at);

CREATE TABLE greenfield_community_event_change_policies (
  event_id TEXT PRIMARY KEY REFERENCES greenfield_community_events(event_id) ON DELETE CASCADE,
  self_service_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  closes_hours_before INTEGER NOT NULL DEFAULT 0 CHECK (closes_hours_before BETWEEN 0 AND 720),
  updated_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_community_event_transfers (
  transfer_id TEXT PRIMARY KEY,
  community_id TEXT NOT NULL REFERENCES greenfield_communities(community_id) ON DELETE CASCADE,
  from_event_id TEXT NOT NULL REFERENCES greenfield_community_events(event_id) ON DELETE CASCADE,
  to_event_id TEXT NOT NULL REFERENCES greenfield_community_events(event_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (from_event_id <> to_event_id)
);
CREATE INDEX greenfield_community_event_transfers_actor_idx
  ON greenfield_community_event_transfers (actor_id, created_at DESC);

GRANT SELECT, INSERT ON greenfield_creator_subscription_surveys, greenfield_community_event_transfers TO modula_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_community_event_change_policies TO modula_api;
GRANT SELECT ON greenfield_creator_subscription_surveys, greenfield_community_event_change_policies, greenfield_community_event_transfers TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '221')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
