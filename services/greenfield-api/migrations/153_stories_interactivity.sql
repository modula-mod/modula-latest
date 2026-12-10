-- 153_stories_interactivity: P8 Stories+ (interactive stickers, close
-- friends, 15-minute story editing, music).
--
-- Interactive stickers live on story items (greenfield_story_stickers):
-- one sticker per kind per item (poll, quiz, question, addYours). A poll
-- sticker reuses the P6 post-poll rules (migration 137): 2-4 options of at
-- most 25 characters, open between 5 minutes and 7 days, one vote per
-- actor, changeable when allow_vote_changes, results visibility
-- always / afterVote / afterClose. A quiz sticker is a poll with a
-- correct option; the correct answer is revealed after the viewer answers
-- or the quiz closes. Question and Add Yours stickers collect text
-- responses (greenfield_story_sticker_responses): question replies are
-- private to the story owner, Add Yours replies form a public chain
-- visible to anyone who can view the story. One response per actor per
-- sticker; a poll/quiz response is an option_id, a question/Add Yours
-- response is text. Options live in the sticker payload JSONB (not a
-- separate table) so a sticker is one row; option ids are validated
-- against the payload at response time.
--
-- Close friends (greenfield_close_friends) is the owner's private list.
-- A story posted with visibility 'close' is viewable only by that list
-- (previously 'close' behaved like 'followers' — any follower could view
-- it; this migration makes the audience real). Adding requires the
-- target to follow the owner.
--
-- Story editing (15 minutes from posting, IG model): greenfield_story_items
-- gains edited_at (set on any successful edit; the client shows an
-- 'Edited' label when present) and music (JSONB track reference only:
-- provider, trackId, title, artist, optional startsAtMs/durationMs).
-- Music licensing is explicitly out of scope: no audio is stored or
-- served, the field is a reference the client resolves against its own
-- licensed catalogue.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables/columns loses stickers, responses,
-- close-friends lists, music references and edit markers; the down
-- migration drops them and the chain falls back to 152.
--
-- Atlas: R-close-friends (account-private / non-replicable),
-- R-story-stickers (public / replicable, rowLevel: only stickers of
-- public story groups replicate), R-story-sticker-responses
-- (account-private / non-replicable) in
-- tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_close_friends (
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  friend_actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  PRIMARY KEY (owner_actor_id, friend_actor_id),
  CHECK (owner_actor_id <> friend_actor_id)
);
CREATE INDEX greenfield_close_friends_friend_idx
  ON greenfield_close_friends (friend_actor_id)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_story_stickers (
  sticker_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES greenfield_story_items(item_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('poll', 'quiz', 'question', 'addYours')),
  position JSONB NOT NULL DEFAULT '{"x": 0.5, "y": 0.5}'::jsonb,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (item_id, kind)
);
CREATE INDEX greenfield_story_stickers_item_idx
  ON greenfield_story_stickers (item_id)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_story_sticker_responses (
  response_id TEXT PRIMARY KEY,
  sticker_id TEXT NOT NULL REFERENCES greenfield_story_stickers(sticker_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  option_id TEXT,
  text TEXT CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sticker_id, actor_id),
  CHECK (option_id IS NOT NULL OR text IS NOT NULL)
);
CREATE INDEX greenfield_story_sticker_responses_sticker_idx
  ON greenfield_story_sticker_responses (sticker_id);
CREATE INDEX greenfield_story_sticker_responses_count_idx
  ON greenfield_story_sticker_responses (sticker_id, option_id)
  WHERE option_id IS NOT NULL;

ALTER TABLE greenfield_story_items ADD COLUMN music JSONB;
ALTER TABLE greenfield_story_items ADD COLUMN edited_at TIMESTAMPTZ;

REVOKE ALL ON greenfield_close_friends FROM PUBLIC, modula_api, modula_worker;
REVOKE ALL ON greenfield_story_stickers FROM PUBLIC, modula_api, modula_worker;
REVOKE ALL ON greenfield_story_sticker_responses FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_close_friends, greenfield_story_stickers, greenfield_story_sticker_responses
  TO modula_api, modula_worker;
GRANT SELECT ON
  greenfield_close_friends, greenfield_story_stickers, greenfield_story_sticker_responses
  TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '153')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
