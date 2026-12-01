-- 123_greenfield_feed_pins: per-account feed pins ("My Feeds" order) +
-- admit 'feed' as a module contribution type (design §1.2, §2.3).
--
-- A feed is a module: a pinned feed is always installed, an installed feed
-- need not be pinned. Built-ins are pinnable too (their order is
-- user-chosen; module_id is NULL for built-ins, which have no module).
-- Unpin removes the row; uninstall removes that account's pins for the
-- module (the uninstall service deletes by account_id + module_id when the
-- uninstall transition is enqueued — GreenfieldModuleUninstallService).
--
-- The contribution_type CHECK is widened following the migration-070
-- pattern (drop + re-add): PR #273 registered 'feed' in the release
-- import map, but a feed manifest would still fail at release import
-- against the 070 CHECK without this. No sequences (avoids the
-- ledger-security sequence-coverage check).
--
-- Reversible: pins are user preference state, re-creatable by re-pinning.
-- The down migration drops the table and narrows the CHECK back (deleting
-- any 'feed' contributions first, following the 070 down pattern).

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed'));

CREATE TABLE greenfield_feed_pins (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  feed_id TEXT NOT NULL CHECK (char_length(btrim(feed_id)) BETWEEN 1 AND 200),
  module_id TEXT NULL CHECK (module_id IS NULL OR char_length(btrim(module_id)) BETWEEN 1 AND 200),
  position INTEGER NOT NULL CHECK (position >= 0),
  pinned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, feed_id)
);
CREATE INDEX greenfield_feed_pins_account_position_idx
  ON greenfield_feed_pins(account_id, position);

REVOKE ALL ON greenfield_feed_pins FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_feed_pins TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_feed_pins TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '123')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
