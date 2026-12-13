-- 187 down (provisional number): drop the Genesis equipped look only.
-- Genesis instances, DNA, certificates and inventory are untouched.
DROP TABLE IF EXISTS greenfield_moliboo_genesis_equipped;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
