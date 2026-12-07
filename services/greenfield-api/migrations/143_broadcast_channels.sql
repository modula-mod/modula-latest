-- 143_broadcast_channels: broadcast channels (P4).
--
-- IG Broadcast Channels model: a one-to-many creator channel. The owner
-- posts announcements (text / photo / video / voice-note messages, plus
-- polls); followers react and vote but cannot reply — there is no reply
-- endpoint by design, and only the owner can post to a channel.
--
-- Channel polls reuse the P6 post-poll machinery (migration 137 /
-- domains/posts/polls.ts): same X-model validation (2-4 options, each
-- 1-25 characters, open 5 minutes to 7 days), one vote per actor,
-- changeable when allow_vote_changes, advisory-locked voting, same audit
-- + outbox event pattern. The poll validators are imported from polls.ts,
-- so the boundaries cannot drift apart.
--
-- Tables:
--   greenfield_broadcast_channels — one row per channel (public in v1;
--     subscriber-only channels arrive with P2 and will add a visibility
--     column then, not now).
--   greenfield_broadcast_channel_follows — follower edges (account-owned,
--     like community memberships).
--   greenfield_broadcast_channel_messages — owner-only announcements.
--     `kind` is the media kind; a message carrying a poll reports kind
--     'poll' in the DTO (derived, not stored — see the service).
--   greenfield_broadcast_channel_message_reactions — one reaction per
--     follower per message, from GREENFIELD_REACTION_TYPES.
--   greenfield_broadcast_channel_polls / _options / _votes — one poll per
--     message, same shape as greenfield_post_polls (migration 137).
--
-- Counts (followers, messages, reactions) are computed by query, not
-- denormalized — the feeds (136) and post-poll (137) precedent. Blocks
-- and mutes are enforced by the service (an owner the viewer blocked or
-- muted, or who blocked the viewer, makes the channel read as missing).
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables loses the channels, follows, messages,
-- reactions and polls; the down migration drops them and the chain falls
-- back to 142.
--
-- Atlas: R-broadcast-channels (public / replicable, rowLevel: only public
-- channels replicate), R-broadcast-channel-follows (account-private /
-- replicable), R-broadcast-channel-messages (public / replicable,
-- rowLevel: only messages of public channels replicate),
-- R-broadcast-channel-message-reactions (account-private /
-- metadata-only), R-broadcast-channel-polls (public / replicable,
-- rowLevel: only polls of public channels replicate),
-- R-broadcast-channel-poll-options (public / replicable, same rowLevel),
-- R-broadcast-channel-poll-votes (account-private / non-replicable)
-- in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_broadcast_channels (
  channel_id TEXT PRIMARY KEY,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  owner_account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 280),
  icon TEXT CHECK (icon IS NULL OR char_length(icon) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE INDEX greenfield_broadcast_channels_owner_idx
  ON greenfield_broadcast_channels (owner_actor_id)
  WHERE deleted_at IS NULL;

CREATE INDEX greenfield_broadcast_channels_created_idx
  ON greenfield_broadcast_channels (created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_broadcast_channel_follows (
  channel_id TEXT NOT NULL REFERENCES greenfield_broadcast_channels(channel_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  account_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel_id, actor_id)
);

CREATE INDEX greenfield_broadcast_channel_follows_actor_idx
  ON greenfield_broadcast_channel_follows (actor_id);

CREATE INDEX greenfield_broadcast_channel_follows_count_idx
  ON greenfield_broadcast_channel_follows (channel_id);

CREATE TABLE greenfield_broadcast_channel_messages (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES greenfield_broadcast_channels(channel_id) ON DELETE CASCADE,
  author_actor_id TEXT NOT NULL REFERENCES actors(id),
  kind TEXT NOT NULL CHECK (kind IN ('text', 'photo', 'video', 'voice')),
  text TEXT CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 5000),
  media_url TEXT CHECK (media_url IS NULL OR char_length(media_url) BETWEEN 1 AND 2048),
  media_kind TEXT CHECK (media_kind IS NULL OR media_kind IN ('photo', 'video', 'voice')),
  media_mime_type TEXT CHECK (media_mime_type IS NULL OR char_length(media_mime_type) BETWEEN 1 AND 100),
  media_duration_seconds INTEGER CHECK (media_duration_seconds IS NULL OR media_duration_seconds BETWEEN 1 AND 3600),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  -- A text message carries text and no media; a photo/video/voice
  -- message carries media of its own kind (text is then an optional
  -- caption). The service validates the same rules with clear errors.
  CHECK (
    (kind = 'text' AND text IS NOT NULL AND media_url IS NULL AND media_kind IS NULL)
    OR (kind <> 'text' AND media_url IS NOT NULL AND media_kind = kind)
  )
);

CREATE INDEX greenfield_broadcast_channel_messages_channel_idx
  ON greenfield_broadcast_channel_messages (channel_id, created_at DESC, message_id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_broadcast_channel_message_reactions (
  message_id TEXT NOT NULL REFERENCES greenfield_broadcast_channel_messages(message_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  reaction_type TEXT NOT NULL CHECK (reaction_type IN ('like', 'love', 'laugh', 'fire', 'celebrate', 'insightful', 'support', 'curious')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, actor_id)
);

CREATE INDEX greenfield_broadcast_channel_message_reactions_count_idx
  ON greenfield_broadcast_channel_message_reactions (message_id, reaction_type);

CREATE TABLE greenfield_broadcast_channel_polls (
  poll_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE REFERENCES greenfield_broadcast_channel_messages(message_id) ON DELETE CASCADE,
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
-- No CHECK (closes_at > created_at): closes_at is a service-validated
-- business rule (5 minutes to 7 days from creation, see parsePollClosesAt
-- in domains/posts/polls.ts), same as the post-poll table in 137.

CREATE INDEX greenfield_broadcast_channel_polls_message_idx
  ON greenfield_broadcast_channel_polls (message_id)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_broadcast_channel_poll_options (
  poll_id TEXT NOT NULL REFERENCES greenfield_broadcast_channel_polls(poll_id) ON DELETE CASCADE,
  option_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 25),
  PRIMARY KEY (poll_id, option_id),
  UNIQUE (poll_id, position)
);

CREATE TABLE greenfield_broadcast_channel_poll_votes (
  poll_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (poll_id, actor_id),
  FOREIGN KEY (poll_id, option_id)
    REFERENCES greenfield_broadcast_channel_poll_options(poll_id, option_id)
    ON DELETE CASCADE
);

CREATE INDEX greenfield_broadcast_channel_poll_votes_count_idx
  ON greenfield_broadcast_channel_poll_votes (poll_id, option_id);

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('channel.created','broadcastChannel','internal','guarded-idempotent'),
    ('channel.updated','broadcastChannel','internal','guarded-idempotent'),
    ('channel.deleted','broadcastChannel','internal','guarded-idempotent'),
    ('channel.followed','broadcastChannelFollow','internal','safe-idempotent'),
    ('channel.unfollowed','broadcastChannelFollow','internal','safe-idempotent'),
    ('channel.message-created','broadcastChannelMessage','internal','guarded-idempotent'),
    ('channel.message-deleted','broadcastChannelMessage','internal','guarded-idempotent'),
    ('channel.message-reacted','broadcastChannelMessageReaction','internal','safe-idempotent'),
    ('channel.poll-created','broadcastChannelPoll','internal','guarded-idempotent'),
    ('channel.poll-voted','broadcastChannelPollVote','private','safe-idempotent'),
    ('channel.poll-updated','broadcastChannelPoll','internal','guarded-idempotent')
)
INSERT INTO greenfield_event_schema_registry (
  event_type, event_version, owner, aggregate_type, json_schema,
  compatibility_policy, retention_policy, data_classification,
  permitted_subscribers, replay_policy, lifecycle_state, created_at, updated_at
)
SELECT
  event_type,
  '1.0.0',
  'channels',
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

REVOKE ALL ON greenfield_broadcast_channels FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channels TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channels TO modula_api;

REVOKE ALL ON greenfield_broadcast_channel_follows FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_follows TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_follows TO modula_api;

REVOKE ALL ON greenfield_broadcast_channel_messages FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_messages TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_messages TO modula_api;

REVOKE ALL ON greenfield_broadcast_channel_message_reactions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_message_reactions TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_message_reactions TO modula_api;

REVOKE ALL ON greenfield_broadcast_channel_polls FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_polls TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_polls TO modula_api;

REVOKE ALL ON greenfield_broadcast_channel_poll_options FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_poll_options TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_poll_options TO modula_api;

REVOKE ALL ON greenfield_broadcast_channel_poll_votes FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_poll_votes TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_poll_votes TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '143')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
