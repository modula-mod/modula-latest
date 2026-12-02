-- 131_developer_install_codes
--
-- Builder Programme step 6: install codes + grants (PLAN.md §2.3/§3 step 6).
-- Codes are hashed at rest (SHA-256 of the compact Crockford code); the
-- plaintext is shown once, at issue, and never stored. A grant is one row
-- per account that redeemed a code; it survives code revocation (revocation
-- stops new redemptions, it does not uninstall anyone). A code may be
-- scoped to one developer release (a release-scoped code dies when that
-- release is superseded); an unscoped code grants any release of the
-- product. Invitations (step 7) reuse the grants table with source
-- 'invitation'.

CREATE TABLE greenfield_developer_install_codes (
  install_code_id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES greenfield_developer_products(product_id) ON DELETE CASCADE,
  developer_release_id TEXT REFERENCES greenfield_developer_releases(developer_release_id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  created_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
  uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  max_accounts INTEGER CHECK (max_accounts IS NULL OR max_accounts >= 1),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_developer_install_codes_product_idx ON greenfield_developer_install_codes(product_id, created_at DESC);

CREATE TABLE greenfield_developer_install_grants (
  grant_id TEXT PRIMARY KEY,
  install_code_id TEXT NOT NULL REFERENCES greenfield_developer_install_codes(install_code_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'code' CHECK (source IN ('code', 'invitation')),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(install_code_id, account_id)
);
CREATE INDEX greenfield_developer_install_grants_account_idx ON greenfield_developer_install_grants(account_id, granted_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_developer_install_codes,
  greenfield_developer_install_grants
TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '131')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
