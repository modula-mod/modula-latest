-- 149_post_scheduling_drafts_edits: post scheduling, drafts already exist,
-- edit post within 1 hour (5 edits max) with edit history (P13, "Composer").
--
-- State before this migration (audit 2026-12-04, main 780ed2ee):
--   * Drafts already exist end to end (migration 087: greenfield_post_drafts
--     + greenfield_post_draft_content, domains/drafts/service.ts,
--     /v1/me/drafts routes). This migration does NOT rebuild them.
--   * PATCH /v1/posts/:postId already edits post text (writes.ts update),
--     but with no time window, no edit cap, no history and no Edited label.
--     This migration adds the window/cap/history/label columns; the service
--     enforces them.
--   * Scheduled posts do not exist at all (only DM scheduled send,
--     greenfield_scheduled_messages). This migration adds the scheduled-post
--     tables; the worker publishes them through the background_jobs fabric
--     (job type scheduled-post.publish, available_at = publish_at).
--
-- Design:
--   * A scheduled post stores the same payload as a draft (text, feed,
--     audience, replyPermission, attachment content, publishToAtproto) plus
--     publish_at. Attachments stay reserved by the scheduled post until it
--     publishes or is cancelled; the direct post-create path refuses an
--     attachment reserved by a pending scheduled post (same rule as drafts).
--   * The worker claims due rows with FOR UPDATE SKIP LOCKED (the DM
--     claimDue shape) and publishes idempotently: the published post carries
--     idempotency_key 'scheduled-post:<scheduled_post_id>', so a retried job
--     or a re-claimed stale 'publishing' row never publishes twice.
--   * Edit history keeps every prior text (previous_text / new_text) with
--     the editor and an edit number; posts.edited_at + posts.edit_count are
--     maintained by the same transaction so feed hydration never needs an
--     extra query to render the Edited label.
--
-- Limits (configurable defaults, flagged for Andrei): schedule 1 minute to
-- 30 days ahead, at most 50 pending scheduled posts per actor; edit within
-- 1 hour of posting, at most 5 edits.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables loses scheduled posts and edit history;
-- the down migration drops them and the chain falls back to 150.
--
-- Atlas: R-post-scheduled-posts (account-private / replicable, drafts move
-- with the account), R-post-scheduled-post-content (account-private /
-- replicable), R-post-edits (public / replicable, rowLevel: only edits of
-- public posts replicate) in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_scheduled_posts (
  scheduled_post_id UUID PRIMARY KEY,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  idempotency_key TEXT,
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 5000),
  feed TEXT NOT NULL DEFAULT 'following' CHECK (feed IN ('following', 'forYou', 'modules')),
  audience TEXT NOT NULL DEFAULT 'public' CHECK (audience IN ('public', 'followers', 'private')),
  reply_permission TEXT NOT NULL DEFAULT 'everyone' CHECK (reply_permission IN ('everyone', 'followers', 'mentioned', 'none')),
  publish_to_atproto BOOLEAN NOT NULL DEFAULT FALSE,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'publishing', 'sent', 'failed', 'cancelled')),
  publish_at TIMESTAMPTZ NOT NULL,
  published_post_id TEXT REFERENCES posts(id) ON DELETE SET NULL,
  failure_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  background_job_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (owner_actor_id, idempotency_key)
);

CREATE INDEX greenfield_scheduled_posts_due_idx
  ON greenfield_scheduled_posts (publish_at)
  WHERE state IN ('pending', 'publishing');

CREATE INDEX greenfield_scheduled_posts_owner_idx
  ON greenfield_scheduled_posts (owner_actor_id, updated_at DESC);

CREATE TABLE greenfield_scheduled_post_content (
  scheduled_post_id UUID NOT NULL REFERENCES greenfield_scheduled_posts(scheduled_post_id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL REFERENCES attachments(attachment_id),
  content_type TEXT NOT NULL CHECK (content_type IN ('image', 'video', 'audio', 'pdf', 'document')),
  caption TEXT CHECK (caption IS NULL OR char_length(caption) BETWEEN 1 AND 1000),
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scheduled_post_id, attachment_id)
);

CREATE TABLE greenfield_post_edits (
  edit_id UUID PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  editor_actor_id TEXT NOT NULL REFERENCES actors(id),
  previous_text TEXT NOT NULL,
  new_text TEXT NOT NULL CHECK (char_length(new_text) BETWEEN 1 AND 5000),
  edit_number INTEGER NOT NULL CHECK (edit_number >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (post_id, edit_number)
);

CREATE INDEX greenfield_post_edits_post_idx
  ON greenfield_post_edits (post_id, edit_number);

ALTER TABLE posts
  ADD COLUMN edited_at TIMESTAMPTZ,
  ADD COLUMN edit_count INTEGER NOT NULL DEFAULT 0 CHECK (edit_count >= 0);

REVOKE ALL ON greenfield_scheduled_posts FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_scheduled_posts TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_scheduled_posts TO modula_api;
GRANT SELECT, UPDATE ON greenfield_scheduled_posts TO modula_worker;

REVOKE ALL ON greenfield_scheduled_post_content FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_scheduled_post_content TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_scheduled_post_content TO modula_api;
GRANT SELECT ON greenfield_scheduled_post_content TO modula_worker;

REVOKE ALL ON greenfield_post_edits FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_post_edits TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_post_edits TO modula_api;

-- The worker publishes scheduled posts: it writes the post row and its
-- content rows. (SELECT on posts/attachments and UPDATE on attachments the
-- worker already holds from migrations 002/057; INSERT/UPDATE on
-- outbox_events + background_jobs from 002; INSERT on audit_events from
-- 002; INSERT/UPDATE/DELETE on greenfield_domain_events +
-- greenfield_event_deliveries from 018/043.)
GRANT SELECT, INSERT, UPDATE ON posts TO modula_worker;
GRANT SELECT, INSERT ON post_content TO modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '149')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
