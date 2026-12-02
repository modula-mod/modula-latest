-- 130_newsroom_contribution_type
--
-- Builder Programme step 8: admit 'newsroom' as a module contribution type
-- (PLAN.md §2.4/§3 step 8). The manifest package now declares a `newsroom`
-- contribution group (Standard 2.1, mirroring `feeds`); the release import
-- map stores it as contribution_type 'newsroom'. Without this CHECK
-- widening a newsroom manifest validates but fails at release import with a
-- Postgres CHECK violation, aborting the whole registration transaction
-- (same lesson as migration 123 for 'feed').
--
-- Widening only: no tables, no data changes, no sequences (avoids the
-- ledger-security sequence-coverage check). Follows the migration-070 /
-- migration-123 drop + re-add pattern.
--
-- Reversible: the down migration deletes any 'newsroom' contributions first
-- (following the 070/123 down pattern) and narrows the CHECK back.

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '130')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
