-- 130_newsroom_contribution_type (down)
--
-- Restores the migration-123 CHECK (without 'newsroom') and schema version
-- 129. Any 'newsroom' contributions stored while 130 was applied are
-- deleted first (following the 070/123 down pattern) so the narrowed CHECK
-- can be re-added.

DELETE FROM greenfield_module_contributions WHERE contribution_type = 'newsroom';

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '129')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
