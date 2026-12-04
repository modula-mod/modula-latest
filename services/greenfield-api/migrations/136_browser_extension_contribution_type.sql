-- 136_browser_extension_contribution_type
--
-- Browser extensions (framework PR): admit 'browserExtension' as a module
-- contribution type. The manifest package now declares a `browserExtensions`
-- contribution group (Standard 2.1, mirroring `newsroom`) plus a top-level
-- `browser` section; the release import map stores the group as
-- contribution_type 'browserExtension'. Without this CHECK widening a
-- browser-extension manifest validates but fails at release import with a
-- Postgres CHECK violation, aborting the whole registration transaction
-- (same lesson as migration 123 for 'feed' and migration 130 for
-- 'newsroom').
--
-- Widening only: no tables, no data changes, no sequences (avoids the
-- ledger-security sequence-coverage check). Follows the migration-070 /
-- migration-123 / migration-130 drop + re-add pattern.
--
-- Reversible: the down migration deletes any 'browserExtension'
-- contributions first (following the 070/123/130 down pattern) and narrows
-- the CHECK back.

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom','browserExtension'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '136')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
