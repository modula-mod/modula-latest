-- 134_creator_view_tracking
--
-- Creator Studio foundations (a): honest view / reach / profile-view
-- tracking. Two raw event tables, one row per (viewer, target, UTC day).
--
-- DEDUP (deliberate): a viewer counts once per post per day and once per
-- profile per day, however often they scroll past or reopen it. The
-- UNIQUE(viewer, target, viewed_date) constraint is the dedup — ingestion
-- inserts ON CONFLICT DO NOTHING, so a retry or a double-send can never
-- inflate a count. Raw impression counts (every serve / scroll-past,
-- including repeats) are NOT tracked, and are still reported as untracked
-- by GET /v1/creator/insights.
--
-- NO BACKFILL: there is no history to recover. Post views, profile views
-- and reach are zero before the first recorded row, and insights exposes
-- viewTrackingSince (the earliest recorded day for that author) so clients
-- can say "tracking started <date>" instead of showing a flat zero past.
--
-- PRIVACY: viewer_actor_id is stored only because dedup and reach (distinct
-- viewers) need it. It is never returned by any endpoint: insights reads
-- daily counts and distinct-viewer counts only, never per-viewer rows.
-- Own views are never recorded (a viewer equal to the author/owner is
-- skipped at ingestion), matching the existing insights rule that excludes
-- the author's own likes/reactions/comments.
--
-- DATE: viewed_date is the UTC date the server received the event. Clients
-- send no timestamp — a client clock must never be able to backdate a view
-- into an earlier day.
-- AGGREGATION: on read, in the insights query (same pattern as the existing
-- likes/reactions/comments series). No worker job, no aggregate table: the
-- deduped rows ARE the source of truth and the read path stays consistent
-- with the rest of the endpoint.
--
-- RETENTION (follow-up, not this migration): rows older than the 90-day
-- insights window are only needed for viewTrackingSince; a pruning pass
-- can drop them once that is decided. Nothing prunes them yet.

CREATE TABLE greenfield_creator_post_views (
  view_id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  viewer_actor_id TEXT NOT NULL REFERENCES actors(id),
  viewed_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(viewer_actor_id, post_id, viewed_date)
);
CREATE INDEX greenfield_creator_post_views_post_day_idx ON greenfield_creator_post_views(post_id, viewed_date DESC);
CREATE INDEX greenfield_creator_post_views_viewer_day_idx ON greenfield_creator_post_views(viewer_actor_id, viewed_date DESC);

CREATE TABLE greenfield_creator_profile_views (
  view_id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  viewer_actor_id TEXT NOT NULL REFERENCES actors(id),
  viewed_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(viewer_actor_id, profile_id, viewed_date)
);
CREATE INDEX greenfield_creator_profile_views_profile_day_idx ON greenfield_creator_profile_views(profile_id, viewed_date DESC);
CREATE INDEX greenfield_creator_profile_views_viewer_day_idx ON greenfield_creator_profile_views(viewer_actor_id, viewed_date DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_creator_post_views,
  greenfield_creator_profile_views
TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '134')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
