-- 141_community_notes: Community Notes (P15, "Context" module).
--
-- X Community Notes model, Modula way: crowdsourced context on
-- misleading posts. Anyone who can read a post and meets the
-- contributor bar can write a note on it; anyone meeting the bar can
-- rate notes helpful / somewhat helpful / not helpful. A note is
-- SHOWN only when raters across viewpoints agree it is helpful: the
-- bridging algorithm (src/domains/community-notes/bridging.ts, a
-- one-factor matrix factorisation in the spirit of X's open-source
-- algorithm) scores each note by its worst-pole prediction, so a note
-- one viewpoint loves and another hates never reaches readers.
--
-- Notes are public and replicable; ratings are account-private and
-- non-replicable even when the note is public (same as poll votes).
-- The open dataset (notes + anonymised ratings + scores) is served at
-- GET /v1/community-notes/open-data; the ranking code lives in-repo
-- under src/domains/community-notes/ and is documented in
-- docs/community-notes/OPEN-DATA.md.
--
-- Contributor bar (service-enforced, see CommunityNoteService):
-- the account must be active and at least 7 days old. There is no
-- separate enrolment table in v1; the bar is deliberately small and
-- documented so it can be tightened (violations, strikes) later.
--
-- One live note per author per post (partial UNIQUE index); one
-- rating per actor per note (PK), changeable. Ratings are
-- advisory-locked per note so concurrent rates cannot interleave a
-- bridging recompute. Deleting the post cascades its notes and their
-- ratings. No sequences (avoids the ledger-security
-- sequence-coverage check). Reversible: dropping the tables loses
-- the notes and their ratings; the down migration drops them and the
-- chain falls back to 140.
--
-- Atlas: R-community-notes (public / replicable, rowLevel: only
-- notes of public posts replicate), R-community-note-ratings
-- (account-private / non-replicable) in
-- tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_community_notes (
  note_id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_actor_id TEXT NOT NULL REFERENCES actors(id),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  sources JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sources) = 'array'),
  status TEXT NOT NULL DEFAULT 'needs_more_ratings' CHECK (status IN ('needs_more_ratings', 'helpful', 'not_helpful')),
  bridging_score DOUBLE PRECISION CHECK (bridging_score IS NULL OR (bridging_score >= 0 AND bridging_score <= 1)),
  helpful_count INTEGER NOT NULL DEFAULT 0 CHECK (helpful_count >= 0),
  somewhat_helpful_count INTEGER NOT NULL DEFAULT 0 CHECK (somewhat_helpful_count >= 0),
  not_helpful_count INTEGER NOT NULL DEFAULT 0 CHECK (not_helpful_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE UNIQUE INDEX greenfield_community_notes_one_live_per_author_idx
  ON greenfield_community_notes (post_id, author_actor_id)
  WHERE deleted_at IS NULL;

CREATE INDEX greenfield_community_notes_post_idx
  ON greenfield_community_notes (post_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX greenfield_community_notes_helpful_idx
  ON greenfield_community_notes (post_id, bridging_score DESC NULLS LAST, created_at ASC)
  WHERE deleted_at IS NULL AND status = 'helpful';

CREATE TABLE greenfield_community_note_ratings (
  note_id TEXT NOT NULL REFERENCES greenfield_community_notes(note_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  rating TEXT NOT NULL CHECK (rating IN ('helpful', 'somewhat_helpful', 'not_helpful')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (note_id, actor_id)
);

CREATE INDEX greenfield_community_note_ratings_note_idx
  ON greenfield_community_note_ratings (note_id);

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('community-note.created', 'communityNote', 'internal', 'guarded-idempotent'),
    ('community-note.rated', 'communityNoteRating', 'private', 'safe-idempotent'),
    ('community-note.status-changed', 'communityNote', 'internal', 'guarded-idempotent'),
    ('community-note.deleted', 'communityNote', 'internal', 'guarded-idempotent')
)
INSERT INTO greenfield_event_schema_registry (
  event_type, event_version, owner, aggregate_type, json_schema,
  compatibility_policy, retention_policy, data_classification,
  permitted_subscribers, replay_policy, lifecycle_state, created_at, updated_at
)
SELECT
  event_type,
  '1.0.0',
  'community-notes',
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

REVOKE ALL ON greenfield_community_notes FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_community_notes TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_community_notes TO modula_api;

REVOKE ALL ON greenfield_community_note_ratings FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_community_note_ratings TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_community_note_ratings TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '141')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
