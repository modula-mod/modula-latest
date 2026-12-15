-- Finds 555 + 558 + 559 (2026-12-15 hunt). PROVISIONAL 188: many slices claim
-- 188 behind the fenced 187 tip; renumber in landing order, do not bump
-- any fenced pin. Nothing here touches signing or principals.
--
-- 555: private time-coded review rooms for an owner's own UNPUBLISHED
-- video attachments. A version pins one attachment; notes and approvals
-- stay on the version they were made against. Link tokens are stored only
-- as SHA-256. Eligibility (own, ready, video, never attached) is checked
-- when a version is added AND again on every reviewer request, playback
-- included, so publishing the attachment later closes the link's access
-- to it instead of leaving a back door open.
-- 558: an explicit "played at some point" mark, separate from dated play
-- sessions (082). Sessions are never rewritten by the mark, and clearing
-- the mark never erases a session.

CREATE TABLE greenfield_review_rooms (
  room_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_review_rooms_owner_idx
  ON greenfield_review_rooms(owner_account_id, created_at DESC);

CREATE TABLE greenfield_review_room_versions (
  room_id TEXT NOT NULL REFERENCES greenfield_review_rooms(room_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  attachment_id TEXT NOT NULL REFERENCES attachments(attachment_id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, version),
  UNIQUE (room_id, attachment_id)
);

CREATE TABLE greenfield_review_links (
  link_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES greenfield_review_rooms(room_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  token_sha256 TEXT NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  can_comment BOOLEAN NOT NULL DEFAULT TRUE,
  can_download BOOLEAN NOT NULL DEFAULT FALSE,
  can_approve BOOLEAN NOT NULL DEFAULT FALSE,
  can_see_earlier_versions BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at > created_at)
);
CREATE INDEX greenfield_review_links_room_idx
  ON greenfield_review_links(room_id, created_at DESC);

CREATE TABLE greenfield_review_notes (
  note_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  link_id TEXT NOT NULL REFERENCES greenfield_review_links(link_id) ON DELETE CASCADE,
  reviewer_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  at_seconds DOUBLE PRECISION NOT NULL CHECK (at_seconds >= 0 AND at_seconds <= 86400),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (room_id, version) REFERENCES greenfield_review_room_versions(room_id, version) ON DELETE CASCADE
);
CREATE INDEX greenfield_review_notes_room_idx
  ON greenfield_review_notes(room_id, version, at_seconds, created_at);

CREATE TABLE greenfield_review_approvals (
  room_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  link_id TEXT NOT NULL REFERENCES greenfield_review_links(link_id) ON DELETE CASCADE,
  approver_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, version, approver_account_id),
  FOREIGN KEY (room_id, version) REFERENCES greenfield_review_room_versions(room_id, version) ON DELETE CASCADE
);

CREATE TABLE greenfield_gubic_played_marks (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  game_id TEXT NOT NULL REFERENCES greenfield_game_catalogue_entries(game_id),
  marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, game_id)
);

CREATE TABLE greenfield_community_event_form_versions (
  event_id TEXT NOT NULL REFERENCES greenfield_community_events(event_id) ON DELETE CASCADE,
  form_version INTEGER NOT NULL CHECK (form_version >= 1),
  questions JSONB NOT NULL CHECK (jsonb_typeof(questions) = 'array'),
  terms TEXT CHECK (terms IS NULL OR char_length(terms) BETWEEN 1 AND 2000),
  created_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, form_version)
);

CREATE TABLE greenfield_community_event_form_submissions (
  event_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  form_version INTEGER NOT NULL,
  answers JSONB NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  terms_accepted_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, actor_id, form_version),
  FOREIGN KEY (event_id, form_version)
    REFERENCES greenfield_community_event_form_versions(event_id, form_version) ON DELETE CASCADE
);

CREATE TABLE greenfield_community_event_form_exports (
  export_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES greenfield_community_events(event_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  exported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_review_rooms,
  greenfield_review_room_versions, greenfield_review_links,
  greenfield_review_notes, greenfield_review_approvals,
  greenfield_gubic_played_marks, greenfield_community_event_form_versions,
  greenfield_community_event_form_submissions, greenfield_community_event_form_exports TO modula_api;
GRANT SELECT ON greenfield_review_rooms, greenfield_review_room_versions,
  greenfield_review_links, greenfield_review_notes,
  greenfield_review_approvals, greenfield_gubic_played_marks,
  greenfield_community_event_form_versions, greenfield_community_event_form_submissions,
  greenfield_community_event_form_exports TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
