-- MOLIBOO-BONDING-01: daily care actions for a Personal Moliboo.
--
-- A Personal Moliboo (MLB-GEN- registry, see migration 099) is cared for
-- by its owner with small daily acts: feed, play, groom, chat. Each act
-- is one row, at UTC-date granularity: one row per account + instance +
-- action + calendar day, enforced by the primary key. The server always
-- records the current UTC date; it never trusts a client-supplied date.
--
-- Design rules, all enforced here and in src/domains/moliboo-bonding/:
-- * Bonding state is DERIVED in the read path from this history (current
--   streak, longest streak, total care days, bond level). There is no
--   separate level table in v1, so history can never drift from state.
-- * The Genesis tables are untouched: this table only REFERENCES the
--   Genesis instance row (ownership is verified in the service before
--   every read and write). A Personal Moliboo is never transferable, and
--   nothing here creates a transfer path.
-- * Rows are immutable facts: modula_api gets SELECT + INSERT only, no
--   UPDATE or DELETE. A repeat care action for the same day is a no-op
--   (ON CONFLICT DO NOTHING in the service), never an overwrite.
-- * No sequences (avoids the ledger-security sequence-coverage check).
-- * No future-date CHECK in SQL: CURRENT_DATE is session-timezone
--   dependent while the service writes UTC dates, so the "today UTC"
--   rule lives in the service, the only writer.

CREATE TABLE greenfield_moliboo_care_actions (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  moliboo_instance_id TEXT NOT NULL REFERENCES greenfield_moliboo_genesis_instances(instance_id) ON DELETE CASCADE
    CHECK (moliboo_instance_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  action TEXT NOT NULL CHECK (action IN ('feed', 'play', 'groom', 'chat')),
  performed_at DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, moliboo_instance_id, action, performed_at)
);
CREATE INDEX greenfield_moliboo_care_actions_instance_idx
  ON greenfield_moliboo_care_actions(moliboo_instance_id, performed_at DESC);

REVOKE ALL ON greenfield_moliboo_care_actions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_moliboo_care_actions TO modula_worker, modula_backup;
GRANT SELECT, INSERT ON greenfield_moliboo_care_actions TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '115')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
