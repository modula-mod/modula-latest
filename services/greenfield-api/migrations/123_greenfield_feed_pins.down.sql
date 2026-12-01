-- 123_greenfield_feed_pins (down)
--
-- Reversible by design (see the up migration): pins are user preference
-- state, re-creatable by re-pinning, so dropping the table on downgrade
-- loses nothing that cannot be restored by the account. Any 'feed'
-- contributions stored while 123 was applied are deleted first (following
-- the 070 down pattern) so the narrowed CHECK can be re-added.

DROP TABLE IF EXISTS greenfield_feed_pins;

DELETE FROM greenfield_module_contributions WHERE contribution_type = 'feed';
ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;
ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '122')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
