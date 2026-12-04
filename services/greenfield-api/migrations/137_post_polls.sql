-- 137_post_polls: post-level polls (P6, cheap win).
--
-- X model: a post can carry one poll with 2-4 options, each at most
-- 25 characters, open between 5 minutes and 7 days. The machinery is
-- the community-poll machinery (migration 086: greenfield_community_polls
-- / _options / _votes) extended to posts: same vote semantics (one vote
-- per actor, changeable when allow_vote_changes, advisory-locked voting,
-- results visibility always / afterVote / afterClose), same audit +
-- outbox event pattern (post.poll-created / post.poll-voted /
-- post.poll-updated, registered below).
--
-- The post text is the poll question: `question` is optional (NULL when
-- absent) and at most 200 characters when supplied. One poll per post
-- (UNIQUE post_id); deleting the post cascades the poll, its options
-- and its votes. Votes are account-private and non-replicable even when
-- the poll is public (same as community / comment poll votes).
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables loses the polls and their votes; the
-- down migration drops them and the chain falls back to 136.
--
-- Atlas: R-post-polls (public / replicable, rowLevel: only polls of
-- public posts replicate), R-post-poll-options (public / replicable,
-- same rowLevel), R-post-poll-votes (account-private / non-replicable)
-- in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_post_polls (
  poll_id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL UNIQUE REFERENCES posts(id) ON DELETE CASCADE,
  creator_actor_id TEXT NOT NULL REFERENCES actors(id),
  question TEXT CHECK (question IS NULL OR char_length(question) BETWEEN 1 AND 200),
  closes_at TIMESTAMPTZ NOT NULL,
  allow_vote_changes BOOLEAN NOT NULL DEFAULT TRUE,
  results_visibility TEXT NOT NULL DEFAULT 'afterVote' CHECK (results_visibility IN ('always','afterVote','afterClose')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);
-- No CHECK (closes_at > created_at): unlike the community-poll table,
-- closes_at is a service-validated business rule here (5 minutes to
-- 7 days from creation, see parsePollClosesAt), and a CHECK would make
-- it impossible to move a close earlier (admin early-close, tests).

CREATE INDEX greenfield_post_polls_post_idx
  ON greenfield_post_polls (post_id)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_post_poll_options (
  poll_id TEXT NOT NULL REFERENCES greenfield_post_polls(poll_id) ON DELETE CASCADE,
  option_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 25),
  PRIMARY KEY (poll_id, option_id),
  UNIQUE (poll_id, position)
);

CREATE TABLE greenfield_post_poll_votes (
  poll_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (poll_id, actor_id),
  FOREIGN KEY (poll_id, option_id)
    REFERENCES greenfield_post_poll_options(poll_id, option_id)
    ON DELETE CASCADE
);

CREATE INDEX greenfield_post_poll_votes_count_idx
  ON greenfield_post_poll_votes (poll_id, option_id);

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('post.poll-created','postPoll','internal','guarded-idempotent'),
    ('post.poll-voted','postPollVote','private','safe-idempotent'),
    ('post.poll-updated','postPoll','internal','guarded-idempotent')
)
INSERT INTO greenfield_event_schema_registry (
  event_type, event_version, owner, aggregate_type, json_schema,
  compatibility_policy, retention_policy, data_classification,
  permitted_subscribers, replay_policy, lifecycle_state, created_at, updated_at
)
SELECT
  event_type,
  '1.0.0',
  'posts',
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

REVOKE ALL ON greenfield_post_polls FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_post_polls TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_post_polls TO modula_api;

REVOKE ALL ON greenfield_post_poll_options FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_post_poll_options TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_post_poll_options TO modula_api;

REVOKE ALL ON greenfield_post_poll_votes FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_post_poll_votes TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_post_poll_votes TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '137')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
