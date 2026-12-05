-- 153_teen_safety: Teen Accounts + Family Centre (P17).
--
-- TikTok Family Pairing / IG Teen Accounts model, Modula way:
--   * age-gated defaults — under-18 accounts are private by default
--     (profile visibility 'followers'), stricter messaging, sensitive
--     content limits, screen-time / quiet-hours limits;
--   * parental links — a parent links to a teen, the teen accepts, and
--     the parent sees activity summaries (time spent, follows, reports)
--     but NEVER DM content (no conversations, no messages, not even
--     message counts);
--   * reporting on behalf — a linked parent can file a report for their
--     teen (reports.on_behalf_of_actor_id).
--
-- Policy values (age thresholds, defaults, parent visibility) are CONFIG
-- (AppConfig.teenSafety, MODULA_TEEN_SAFETY_* env), not hardcoded here:
-- the migration only stores the data the policy reads. Defaults in the
-- config: teen under 18, young teen under 16, 60 min/day screen time,
-- quiet hours 22:00-07:00, max 2 parents per teen.
--
-- Date of birth lives on greenfield_accounts (one row per person, never
-- exposed in a DTO — only the derived age group is). It is set once via
-- POST /v1/accounts/me/date-of-birth and is immutable afterwards;
-- changing it is a support flow, not an API call, so a teen cannot age
-- themselves out of the defaults.
--
-- Tables:
--   greenfield_family_links — parent<->teen links (pending/active/
--     declined/revoked). One live link per (parent, teen) pair; a teen
--     may have up to config.maxParentsPerTeen active parents.
--   greenfield_teen_safety_settings — per-teen limits. The teen may only
--     ever tighten their own limits; only a linked parent may loosen
--     them (enforced in the service, not by CHECK).
--   greenfield_teen_daily_activity — heartbeat-derived active-minutes
--     accumulator (one row per teen per day), the "time spent" source for
--     parent summaries. Fed by the presence heartbeat, never by content.
--
-- Atlas: R-family-links, R-teen-safety-settings, R-teen-daily-activity
-- (all account-private / non-replicable — see
-- tools/decentralisation-atlas/classifications.mjs). The reports column
-- and the accounts column add no new table.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables/columns loses the links, settings and
-- activity history; the down migration restores schema_version 152.

ALTER TABLE greenfield_accounts
  ADD COLUMN date_of_birth DATE;

ALTER TABLE reports
  ADD COLUMN on_behalf_of_actor_id TEXT REFERENCES actors(id);

CREATE INDEX reports_on_behalf_idx
  ON reports (on_behalf_of_actor_id, created_at DESC)
  WHERE deleted_at IS NULL AND on_behalf_of_actor_id IS NOT NULL;

CREATE TABLE greenfield_family_links (
  id TEXT PRIMARY KEY,
  parent_actor_id TEXT NOT NULL REFERENCES actors(id),
  teen_actor_id TEXT NOT NULL REFERENCES actors(id),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'declined', 'revoked')),
  requested_by TEXT NOT NULL DEFAULT 'parent'
    CHECK (requested_by IN ('parent', 'teen')),
  parent_age_verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (parent_actor_id <> teen_actor_id)
);

CREATE UNIQUE INDEX greenfield_family_links_live_uidx
  ON greenfield_family_links (parent_actor_id, teen_actor_id)
  WHERE status IN ('pending', 'active') AND deleted_at IS NULL;

CREATE INDEX greenfield_family_links_parent_idx
  ON greenfield_family_links (parent_actor_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX greenfield_family_links_teen_idx
  ON greenfield_family_links (teen_actor_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_teen_safety_settings (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id),
  daily_screen_time_minutes INTEGER
    CHECK (daily_screen_time_minutes IS NULL OR daily_screen_time_minutes BETWEEN 0 AND 1440),
  quiet_hours_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  quiet_hours_start SMALLINT NOT NULL DEFAULT 22 CHECK (quiet_hours_start BETWEEN 0 AND 23),
  quiet_hours_end SMALLINT NOT NULL DEFAULT 7 CHECK (quiet_hours_end BETWEEN 0 AND 23),
  quiet_hours_time_zone TEXT,
  messaging_mode TEXT NOT NULL DEFAULT 'followed-only'
    CHECK (messaging_mode IN ('followed-only', 'parents-only', 'off')),
  sensitive_content_limited BOOLEAN NOT NULL DEFAULT TRUE,
  downloads_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  allow_public_profile BOOLEAN NOT NULL DEFAULT FALSE,
  allow_public_profile_granted_by_actor_id TEXT REFERENCES actors(id),
  allow_public_profile_granted_at TIMESTAMPTZ,
  limits_set_by_parent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE greenfield_teen_daily_activity (
  actor_id TEXT NOT NULL REFERENCES actors(id),
  day DATE NOT NULL,
  active_minutes INTEGER NOT NULL DEFAULT 0 CHECK (active_minutes >= 0),
  last_heartbeat_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (actor_id, day)
);

CREATE INDEX greenfield_teen_daily_activity_day_idx
  ON greenfield_teen_daily_activity (actor_id, day DESC);

REVOKE ALL ON greenfield_family_links FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_family_links TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_family_links TO modula_api;

REVOKE ALL ON greenfield_teen_safety_settings FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_teen_safety_settings TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_teen_safety_settings TO modula_api;

REVOKE ALL ON greenfield_teen_daily_activity FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_teen_daily_activity TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_teen_daily_activity TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '153')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
