-- 131_developer_install_codes (down)
--
-- Drops the install-code + grant tables and restores schema version 130.
-- Grants are issuance records only: dropping them removes the entitlement
-- they confer, which is the correct downgrade — installs already made stay
-- installed, and no install depends on a grant row surviving.

DROP TABLE IF EXISTS greenfield_developer_install_grants;
DROP TABLE IF EXISTS greenfield_developer_install_codes;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '130')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
