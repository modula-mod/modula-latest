-- 118_profile_replies_likes: Profile Replies + public Likes shelves.
--
-- SERVER-REQUIREMENTS.md §5 (Missing APIs): the iOS profile Replies and
-- Likes tabs have no server contract. This migration adds the only new
-- stored state the two surfaces need; everything else is a projection of
-- rows that already exist.
--
-- * `profiles.public_likes` — per-account opt-in, default FALSE (likes are
--   private). Read on GET /v1/profiles/:handle as `likes.public`; written
--   by the owner via PATCH /v1/accounts/me/privacy and
--   PATCH /v1/profiles/me (`publicLikes`).
-- * `greenfield_comments (author_actor_id, created_at DESC)` — the Replies
--   list is a projection of the author's comments (replies live only as
--   comments; `posts` has no parent/reply column and none is added —
--   nothing writes post-level replies, so a nullable column would be dead
--   schema). The existing post/parent indexes do not cover author lookups.
-- * `greenfield_reactions (actor_id, created_at DESC) WHERE
--   reaction_type = 'like'` — the Likes list is a projection of the
--   owner's 'like' reactions (the existing like write path,
--   POST /v1/posts/:id/like, stays the only source of truth; no second
--   likes table). Existing indexes are single-column (actor, type,
--   created) and do not serve the ordered per-actor like listing.
--
-- Numbering: 118 follows main tip 116 (#250 took 116; #253 takes 117).
-- Main took 113 via PR #239, 114 via PR #241, 115 via PR #238 and 116 via
-- PR #250 while this branch was in review, so this migration was renumbered
-- 113 -> 114 -> 115 -> 116 -> 118. A gap number was verified to FAIL the
-- GF-SIGN-02 ordering guard, so a free-but-gapped number is not shippable
-- on a branch off main.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS public_likes BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS greenfield_comments_author_created_idx
  ON greenfield_comments (author_actor_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS greenfield_reactions_actor_like_created_idx
  ON greenfield_reactions (actor_id, created_at DESC)
  WHERE reaction_type = 'like';

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '118')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
