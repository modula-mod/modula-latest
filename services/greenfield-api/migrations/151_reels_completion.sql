-- 151_reels_completion: P7 Short video completion (Reels).
--
-- Finishes what exists. GET /v1/reels/:id is ungated in the same change
-- (the MODULA_REELS_BY_ID_ENABLED env gate is removed from
-- register-native-endpoint-routes.ts; the route keeps its auth + visibility
-- rules). On top of the existing reels-as-public-video-posts model
-- (DiscoveryRepository listReels/getReel) this migration adds:
--
-- * Remix links (Duet / Stitch / Remix): a reel that reuses another reel.
--   Duet is side-by-side (layout 'side-by-side' or 'react'); Stitch reuses
--   a clip window (clip_start_ms..clip_end_ms of the source); Remix is a
--   full reuse. One remix reel links at most one source.
-- * Remix settings: per-reel creator opt-outs (allow_duet / allow_stitch /
--   allow_remix, default all allowed).
-- * Series: a creator groups their own reels into an ordered episodic hub
--   (YT Shorts Series model).
-- * Templates: reusable clip-timing templates (clip_count clips of
--   clip_durations_ms each, total at most 20 minutes, IG Reels model).
-- * Trial Reels: a reel published to non-followers only first (IG Trial
--   Reels model). The trial row is the state; the API hides an active
--   trial reel from viewers who follow its author (DiscoveryRepository),
--   and the author promotes (goes wide) or discards it.
-- * View events: per-view watch data behind retention metrics
--   (views, unique viewers, average watch, completion rate, retention
--   curve). Views are account-private analytics, never replicated.
--
-- Replay-as-Reel (P1 LIVE replays) is reserved, not built here: P1 sets
-- ReelItemDto.source 'live-replay' and replayOfLiveStreamId on the reel
-- it publishes as a replay; this migration adds no live tables.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables loses remixes, series, templates,
-- trials and view events; the down migration drops them and the chain
-- falls back to 150.
--
-- Atlas: R-reel-settings (account-private / non-replicable),
-- R-reel-remixes (public / replicable, only remixes of public reels),
-- R-reel-series (public / replicable, only series of public reels),
-- R-reel-series-items (public / replicable, same rowLevel),
-- R-reel-templates (public / replicable, only public templates),
-- R-reel-trials (account-private / non-replicable),
-- R-reel-views (account-private / non-replicable)
-- in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_reel_settings (
  reel_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  allow_duet BOOLEAN NOT NULL DEFAULT TRUE,
  allow_stitch BOOLEAN NOT NULL DEFAULT TRUE,
  allow_remix BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_reel_remixes (
  id TEXT PRIMARY KEY,
  source_reel_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  remix_reel_id TEXT NOT NULL UNIQUE REFERENCES posts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('duet','stitch','remix')),
  layout TEXT NOT NULL DEFAULT 'side-by-side' CHECK (layout IN ('side-by-side','react','full')),
  clip_start_ms INTEGER CHECK (clip_start_ms IS NULL OR clip_start_ms >= 0),
  clip_end_ms INTEGER CHECK (clip_end_ms IS NULL OR clip_end_ms > 0),
  created_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (source_reel_id, remix_reel_id),
  CHECK (kind <> 'stitch' OR (clip_start_ms IS NOT NULL AND clip_end_ms IS NOT NULL AND clip_end_ms > clip_start_ms))
);

CREATE INDEX greenfield_reel_remixes_source_idx
  ON greenfield_reel_remixes (source_reel_id)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_reel_series (
  id TEXT PRIMARY KEY,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
  description TEXT CHECK (description IS NULL OR char_length(description) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX greenfield_reel_series_owner_idx
  ON greenfield_reel_series (owner_actor_id)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_reel_series_items (
  series_id TEXT NOT NULL REFERENCES greenfield_reel_series(id) ON DELETE CASCADE,
  reel_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (series_id, reel_id),
  UNIQUE (series_id, position)
);

CREATE TABLE greenfield_reel_templates (
  id TEXT PRIMARY KEY,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
  description TEXT CHECK (description IS NULL OR char_length(description) <= 500),
  clip_count INTEGER NOT NULL CHECK (clip_count BETWEEN 1 AND 10),
  clip_durations_ms INTEGER[] NOT NULL,
  aspect_ratio TEXT NOT NULL DEFAULT '9:16' CHECK (aspect_ratio IN ('9:16','16:9','1:1','4:5')),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  is_public BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX greenfield_reel_templates_public_idx
  ON greenfield_reel_templates (created_at DESC)
  WHERE deleted_at IS NULL AND is_public;

CREATE TABLE greenfield_reel_trials (
  reel_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  author_actor_id TEXT NOT NULL REFERENCES actors(id),
  status TEXT NOT NULL DEFAULT 'trial' CHECK (status IN ('trial','promoted','discarded')),
  trial_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trial_ends_at TIMESTAMPTZ NOT NULL,
  promoted_at TIMESTAMPTZ,
  discarded_at TIMESTAMPTZ
);

CREATE INDEX greenfield_reel_trials_active_idx
  ON greenfield_reel_trials (trial_ends_at)
  WHERE status = 'trial';

CREATE TABLE greenfield_reel_views (
  id TEXT PRIMARY KEY,
  reel_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  viewer_actor_id TEXT REFERENCES actors(id) ON DELETE SET NULL,
  watch_ms INTEGER NOT NULL CHECK (watch_ms >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (watch_ms <= duration_ms)
);

CREATE INDEX greenfield_reel_views_reel_idx
  ON greenfield_reel_views (reel_id, created_at DESC);

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('reel.remix-created','reelRemix','internal','guarded-idempotent'),
    ('reel.series-created','reelSeries','internal','guarded-idempotent'),
    ('reel.series-updated','reelSeries','internal','guarded-idempotent'),
    ('reel.template-created','reelTemplate','internal','guarded-idempotent'),
    ('reel.template-used','reelTemplate','internal','safe-idempotent'),
    ('reel.trial-started','reelTrial','internal','guarded-idempotent'),
    ('reel.trial-promoted','reelTrial','internal','guarded-idempotent'),
    ('reel.trial-discarded','reelTrial','internal','guarded-idempotent')
)
INSERT INTO greenfield_event_schema_registry (
  event_type, event_version, owner, aggregate_type, json_schema,
  compatibility_policy, retention_policy, data_classification,
  permitted_subscribers, replay_policy, lifecycle_state, created_at, updated_at
)
SELECT
  event_type,
  '1.0.0',
  'reels',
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

REVOKE ALL ON greenfield_reel_settings FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_settings TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_settings TO modula_api;

REVOKE ALL ON greenfield_reel_remixes FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_remixes TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_remixes TO modula_api;

REVOKE ALL ON greenfield_reel_series FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_series TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_series TO modula_api;

REVOKE ALL ON greenfield_reel_series_items FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_series_items TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_series_items TO modula_api;

REVOKE ALL ON greenfield_reel_templates FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_templates TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_templates TO modula_api;

REVOKE ALL ON greenfield_reel_trials FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_trials TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_trials TO modula_api;

REVOKE ALL ON greenfield_reel_views FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_reel_views TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_reel_views TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '151')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
