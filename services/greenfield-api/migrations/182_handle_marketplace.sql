-- Handles v1 + the namespace fixes it must not ship without (design
-- 2026-12-11, Part 2.2/2.3/2.6). Numbered 182 because 181 is held by an
-- open draft PR; the ordering guard will report the gap until 181 lands
-- or this branch is renumbered at merge time — that is deliberate, not
-- an oversight, and merge order is Andrei's call.
--
-- 1. Released handles get a hold. Until now `handle` being the primary
--    key made every released handle permanently unclaimable while
--    availability advertised it as free. Existing released rows are held
--    90 days FROM MIGRATION TIME — the whole burned namespace does not
--    free up on deploy day. released_at stays NULL for them: when they
--    were actually released is not recorded anywhere, and stamping NOW()
--    would invent a fact.
-- 2. greenfield_blocked_handles: exact-entry policy table with
--    provenance per row. Seeded EMPTY on purpose — no reviewed list
--    exists yet, and vendoring a random profanity list unreviewed
--    (false positives across languages; the user base is not
--    English-only) would be worse than the code-versioned pattern rules
--    that ship in the service. The table is how it grows.
-- 3. greenfield_handle_watchlist: private, account-scoped, cap enforced
--    in the service. Deliberately NO index on handle: an index on
--    who-watches-what is a liability without a reader (no release
--    notifications in v1). ON DELETE CASCADE joins account deletion;
--    the export service reads it explicitly.
-- 4. Reserved additions, claimed-safe: a word somebody already holds
--    (primary, profile/page or bot) is skipped and reported, never
--    overridden. Generic `team` is NOT included — every reserved
--    generic is a name a real user cannot have, and that one is
--    Andrei's open call (design 2.9.2).

ALTER TABLE greenfield_handles ADD COLUMN released_at TIMESTAMPTZ;
ALTER TABLE greenfield_handles ADD COLUMN hold_until TIMESTAMPTZ;

UPDATE greenfield_handles
SET hold_until = NOW() + INTERVAL '90 days'
WHERE status = 'released';

CREATE TABLE greenfield_blocked_handles (
  handle TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('abuse', 'fraud', 'impersonation', 'legal')),
  source TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_handle_watchlist (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, handle)
);

DO $$
DECLARE
  word TEXT;
BEGIN
  FOREACH word IN ARRAY ARRAY[
    'moliboo', 'forge', 'nodus', 'gubic', 'aki', 'staff', 'official',
    'moderator', 'finance', 'payments', 'verified'
  ] LOOP
    IF EXISTS (SELECT 1 FROM greenfield_handles WHERE handle = word AND status = 'active')
       OR EXISTS (SELECT 1 FROM profiles WHERE lower(handle) = word AND deleted_at IS NULL)
       OR EXISTS (SELECT 1 FROM greenfield_bots WHERE lower(handle) = word) THEN
      RAISE NOTICE '182_handle_marketplace: reserved word % is already claimed; skipped, not overridden', word;
    ELSE
      INSERT INTO greenfield_reserved_identifiers (identifier, registry_version, applies_to, reason)
      VALUES (word, '2026-12-11.handles-v1', ARRAY['handle', 'mail_local_part'], 'brand-reserved')
      ON CONFLICT (identifier) DO NOTHING;
    END IF;
  END LOOP;
END $$;

GRANT SELECT ON greenfield_blocked_handles TO modula_api;
GRANT SELECT, INSERT, DELETE ON greenfield_handle_watchlist TO modula_api;
GRANT SELECT ON greenfield_blocked_handles, greenfield_handle_watchlist TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '182')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
