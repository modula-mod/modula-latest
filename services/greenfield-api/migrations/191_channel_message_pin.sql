-- 191_channel_message_pin: pin one announcement per broadcast channel
-- (Channels Wave 1, S1).
--
-- Adds pinned_at to greenfield_broadcast_channel_messages (migration
-- 143). A message is pinned when pinned_at is not null. Single-pin
-- semantics: at most one pinned message per channel, enforced by the
-- partial unique index below; pinning a second announcement clears the
-- first one's pinned_at in the same transaction (service), and deleting
-- a message clears its pin. The announcement list orders the pinned
-- message first, then the rest newest-first as before.
--
-- The new outbox event types channel.message-pinned and
-- channel.message-unpinned are registered with the same shape migration
-- 143 used for the other channel events.
--
-- Reversible: the down migration removes the two registry rows, drops
-- the index and the column; the chain falls back to 190.

ALTER TABLE greenfield_broadcast_channel_messages
  ADD COLUMN pinned_at TIMESTAMPTZ;

CREATE UNIQUE INDEX greenfield_broadcast_channel_messages_one_pin_idx
  ON greenfield_broadcast_channel_messages (channel_id)
  WHERE pinned_at IS NOT NULL;

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('channel.message-pinned','broadcastChannelMessage','internal','guarded-idempotent'),
    ('channel.message-unpinned','broadcastChannelMessage','internal','guarded-idempotent')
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
  '["greenfield.audit","greenfield.search","greenfield.notifications","greenfield.analytics"]'::jsonb,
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

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '191')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
