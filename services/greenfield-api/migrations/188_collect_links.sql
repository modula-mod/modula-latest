-- 188_collect_links (X find 498, PROVISIONAL number -- renumber at merge
-- if another 188 lands first): authenticated Collect file-request links.
-- Anonymous upload is NOT in this migration and must not be added without
-- the scanning/abuse gates in docs/security/collect-links-threat-model.md.
-- Only the SHA-256 hash of a 256-bit token is stored. Submissions bind a
-- ready private attachment, start quarantined, and removeOrphan refuses a
-- bound attachment so it cannot be deleted out from under the inbox
-- (FK cascade keeps account deletion working).

CREATE TABLE greenfield_collect_links (
  link_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
  instructions TEXT CHECK (instructions IS NULL OR char_length(instructions) BETWEEN 1 AND 1000),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  allowed_mime_types JSONB NOT NULL CHECK (jsonb_typeof(allowed_mime_types) = 'array'),
  max_file_bytes BIGINT NOT NULL CHECK (max_file_bytes BETWEEN 1 AND 26214400),
  max_files INTEGER NOT NULL CHECK (max_files BETWEEN 1 AND 200),
  max_total_bytes BIGINT NOT NULL CHECK (max_total_bytes BETWEEN 1 AND 524288000),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (max_total_bytes >= max_file_bytes),
  CHECK (expires_at > created_at)
);
CREATE INDEX greenfield_collect_links_owner_idx ON greenfield_collect_links (owner_account_id, created_at DESC);

CREATE TABLE greenfield_collect_submissions (
  submission_id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES greenfield_collect_links(link_id) ON DELETE CASCADE,
  submitter_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL UNIQUE REFERENCES attachments(attachment_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('quarantined','accepted','rejected')),
  byte_size BIGINT NOT NULL CHECK (byte_size >= 1),
  mime_type TEXT NOT NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((status = 'quarantined') = (decided_at IS NULL))
);
CREATE INDEX greenfield_collect_submissions_link_idx ON greenfield_collect_submissions (link_id, created_at DESC);
CREATE INDEX greenfield_collect_submissions_submitter_idx ON greenfield_collect_submissions (submitter_account_id, created_at DESC);

REVOKE ALL ON greenfield_collect_links, greenfield_collect_submissions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_collect_links, greenfield_collect_submissions TO modula_api;
GRANT SELECT ON greenfield_collect_links, greenfield_collect_submissions TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
