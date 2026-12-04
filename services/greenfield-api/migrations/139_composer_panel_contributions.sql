-- 139_composer_panel_contributions
--
-- Panel extensions, server side (D1/D3/D6, S1/S3):
-- 1. Admit 'composerPanel' as a module contribution type. A module declares
--    a `composerPanels` group in its manifest; the release import map stores
--    it as contribution_type 'composerPanel' (the widening follows the
--    migration-130 / migration-123 drop + re-add pattern). Without this
--    CHECK widening a composerPanel manifest validates but fails at release
--    import with a Postgres CHECK violation, aborting the whole registration
--    transaction.
-- 2. Per-account, per-contribution on/off state. `registration_status` on
--    greenfield_module_contributions is release-level (shared by every
--    account), so a user's tab toggle cannot live there. This table keys the
--    preference by (account, module, contribution key) — not by release —
--    so it survives module updates. No row means "manifest default"
--    (enabledByDefault, default true). Atlas: covered by the existing
--    R-mod-general prefix rule (greenfield_module_*, owner modules,
--    account-private, non-replicable); no new classification needed.
--    Writer evidence comes from GreenfieldModuleContributionService
--    (api-atlas source scan observes the API writes).
--
-- Reversible: the down migration drops the states table first and narrows
-- the CHECK back to the pre-composerPanel list. Down sets schema_version
-- to '136', the current tip on main (135_foundry_provenance is
-- forward-only, so a further automated downgrade refuses there).

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom','browserExtension','composerPanel'));

CREATE TABLE greenfield_module_contribution_states (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  module_id TEXT NOT NULL,
  contribution_key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, module_id, contribution_key)
);
CREATE INDEX greenfield_module_contribution_states_module_idx ON greenfield_module_contribution_states(module_id, contribution_key);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_module_contribution_states TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '139')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
