-- 189 PROVISIONAL (X-audit finds 419/422/423, 2026-12-15).
-- Numbering: main ends at 187; 188 is taken by the unpushed quiet-rules
-- worktree and draft principals work, and several 187 provisionals exist
-- on open drafts (#466/#467). Renumber at merge if another 189 lands first.
-- Expand-only: three new tables, no changes to existing rows.
--
-- 419: community-authored rules as immutable versions. The existing
-- community DTO already carries description/created/join+posting policy
-- and memberships already carry owner/admin/moderator roles; what was
-- missing was rules the community itself wrote, versioned so a moderation
-- action or appeal can cite the exact text in force at the time.
-- 422: primary-identity search relevance feedback for public search only.
-- The query text is stored normalised so the same query can be lightly
-- re-ranked for that primary identity alone; rows are clearable by the
-- owner. Never written for E2EE/private search: the service verifies an
-- active public search document for the entity inside the write
-- transaction, so arbitrary, followers-only and private ids are refused.
-- The 20-per-UTC-day cap counts from a count-only daily ledger (no query
-- text, no DELETE grant) that clearing feedback does not erase.
-- 423: self-declared fan/parody label, one per identity. A declaration,
-- never verification, never sold, and never a shield: impersonation
-- reports (existing moderation category) apply exactly as before.

CREATE TABLE greenfield_community_rule_versions (
  community_id TEXT NOT NULL REFERENCES greenfield_communities(community_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  rules JSONB NOT NULL CHECK (jsonb_typeof(rules) = 'array' AND jsonb_array_length(rules) BETWEEN 1 AND 20),
  author_actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (community_id, version)
);

CREATE TABLE greenfield_search_relevance_feedback (
  actor_id TEXT NOT NULL REFERENCES actors(id),
  query_normalised TEXT NOT NULL CHECK (char_length(query_normalised) BETWEEN 1 AND 500),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('post','profile','module','module-release')),
  entity_id TEXT NOT NULL CHECK (char_length(entity_id) BETWEEN 1 AND 200),
  relevant BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (actor_id, query_normalised, entity_type, entity_id)
);
CREATE INDEX greenfield_search_feedback_actor_recent_idx
  ON greenfield_search_relevance_feedback (actor_id, created_at DESC);

CREATE TABLE greenfield_search_feedback_daily_usage (
  actor_id TEXT NOT NULL REFERENCES actors(id),
  usage_day DATE NOT NULL,
  new_feedback_count INTEGER NOT NULL CHECK (new_feedback_count BETWEEN 0 AND 20),
  PRIMARY KEY (actor_id, usage_day)
);

CREATE TABLE greenfield_declared_identity_labels (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id),
  label TEXT NOT NULL CHECK (label IN ('fan','parody')),
  subject TEXT CHECK (subject IS NULL OR char_length(subject) BETWEEN 1 AND 80),
  declared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON greenfield_community_rule_versions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_community_rule_versions TO modula_worker, modula_backup;
GRANT SELECT, INSERT ON greenfield_community_rule_versions TO modula_api;

REVOKE ALL ON greenfield_search_relevance_feedback FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_search_relevance_feedback TO modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_search_relevance_feedback TO modula_api;

REVOKE ALL ON greenfield_search_feedback_daily_usage FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_search_feedback_daily_usage TO modula_backup;
-- No DELETE: clearing feedback must never reset the daily cap.
GRANT SELECT, INSERT, UPDATE ON greenfield_search_feedback_daily_usage TO modula_api;

REVOKE ALL ON greenfield_declared_identity_labels FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_declared_identity_labels TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_declared_identity_labels TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '189')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
