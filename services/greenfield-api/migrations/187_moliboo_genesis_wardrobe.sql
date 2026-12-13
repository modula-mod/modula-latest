-- 187_moliboo_genesis_wardrobe (PROVISIONAL NUMBER, queued): the canonical
-- equipped look for a bonded Personal Moliboo.
--
-- Why a new table, honestly: greenfield_moliboo_equipped (083/084) dresses
-- game and pack characters only. Its character_id CHECK admits
-- moliboo.<family>.<name> or moliboo.<numeric>, it has no foreign key, and
-- writing a Personal there under a sentinel id would risk identity
-- confusion with a real game character row. A Personal is a Genesis
-- instance (099), so its wardrobe keys on that instance with a real FK.
--
-- One row per instance, ever: the instance is the primary key, and the
-- instance is already UNIQUE per account, so no account column can drift
-- from its companion. Item ids are validated in the service against the
-- fenced catalogue (cosmetic, wearable, unrevoked, active, free or owned;
-- premium never in P0) exactly as game loadouts are; JSONB mirrors 083.
-- Nothing here touches DNA, the certificate, the bond or transfer status:
-- changing a look can never rewrite who the companion is. No prices,
-- rarity, supply, trade or transfer column exists; a bonded Personal and
-- its essentials are never tradable. Account deletion deletes this row
-- explicitly (modula_api holds DELETE here, unlike Genesis itself) and
-- the FK cascade covers instance removal.

CREATE TABLE greenfield_moliboo_genesis_equipped (
  instance_id TEXT PRIMARY KEY REFERENCES greenfield_moliboo_genesis_instances(instance_id) ON DELETE CASCADE,
  item_ids JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(item_ids) = 'array' AND jsonb_array_length(item_ids) <= 10),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON greenfield_moliboo_genesis_equipped FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_moliboo_genesis_equipped TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_moliboo_genesis_equipped TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
