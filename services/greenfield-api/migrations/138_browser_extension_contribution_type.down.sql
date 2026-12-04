-- 138_browser_extension_contribution_type (down)
--
-- Restores the migration-135 CHECK (without 'browserExtension') and schema version
-- 135. Any 'browserExtension' contributions stored while 138 was applied are
-- deleted first (following the 070/123/130 down pattern) so the narrowed CHECK
-- can be re-added.
--
-- NOTE: restores 135 because 136 (feeds, PR #334) and 137 (polls, PR #338)
-- have not merged yet; once 137 lands, flip the schema_version below to
-- '137' (and the rollback-test expectations) at rebase time.

DELETE FROM greenfield_module_contributions WHERE contribution_type = 'browserExtension';

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '135')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
