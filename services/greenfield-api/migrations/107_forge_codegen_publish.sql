-- 107_forge_codegen_publish
--
-- Forge codegen + publish (Founder Alpha): server-side drafts, deterministic
-- codegen, validation, the review gate, and signed publish through the
-- existing publisher path (GreenfieldModuleReleaseService).
--
-- Tables:
-- * forge_drafts — one draft per (owner, moduleId, version). A draft is JSON
--   data, never code: the author describes the module, the generator emits
--   the registry manifest from the pinned template. Status transitions are
--   enforced by the trigger below AND in src/forge/service.ts; the two must
--   stay identical.
-- * forge_reviews — insert-only decision rows. A review row is created AT
--   decision time (approve/reject), never at submit time: submit-for-review
--   only moves the draft to in_review. Approval is bound to the exact
--   package hash reviewed; any byte change after approval voids it (the
--   publish step re-checks hash equality, and editing an approved draft
--   reopens it to draft).
--
-- Reviewer (decided by the build task, Founder Alpha): any account whose
-- primary_handle is in MODULA_ADMIN_HANDLES (GreenfieldModulePublisherService
-- .requireAdminAccount) — in Founder Alpha that is Andrei only. The
-- mechanism already supports a wider admin set the moment another admin
-- handle is named; two-person review when the first non-first-party module
-- is proposed.
--
-- The server never signs. Publish requires an externally-made Ed25519
-- signature over the modula.publisher-release.v1 statement, verified
-- against a registered ACTIVE key (the Genesis verify-not-sign pattern).

CREATE TABLE forge_drafts (
  draft_id TEXT PRIMARY KEY CHECK (draft_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  module_id TEXT NOT NULL CHECK (module_id ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  version TEXT NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  draft_json JSONB NOT NULL CHECK (jsonb_typeof(draft_json) = 'object'),
  generated_manifest_json JSONB NULL CHECK (generated_manifest_json IS NULL OR jsonb_typeof(generated_manifest_json) = 'object'),
  validation_json JSONB NULL CHECK (validation_json IS NULL OR jsonb_typeof(validation_json) = 'object'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'generated', 'validated', 'in_review', 'approved', 'published', 'rejected')),
  package_sha256 TEXT NULL CHECK (package_sha256 IS NULL OR package_sha256 ~ '^[0-9a-f]{64}$'),
  template_pin TEXT NULL,
  template_source_commit TEXT NULL CHECK (template_source_commit IS NULL OR template_source_commit ~ '^[0-9a-f]{40}$'),
  idempotency_key TEXT NULL,
  release_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (owner_account_id, module_id, version)
);
CREATE UNIQUE INDEX forge_drafts_owner_idempotency_idx
  ON forge_drafts(owner_account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX forge_drafts_owner_status_idx ON forge_drafts(owner_account_id, status);
CREATE INDEX forge_drafts_module_version_idx ON forge_drafts(module_id, version);

-- The status machine. Mirrors src/forge/service.ts FORGE_DRAFT_TRANSITIONS.
-- Editing an approved draft reopens it (approved -> draft) and voids the
-- approval: the publish step refuses any approval whose hash no longer
-- matches the draft's current package hash.
CREATE OR REPLACE FUNCTION forge_validate_draft_transition() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  IF (OLD.status = 'draft' AND NEW.status IN ('generated')) OR
     (OLD.status = 'generated' AND NEW.status IN ('validated', 'draft')) OR
     (OLD.status = 'validated' AND NEW.status IN ('generated', 'draft', 'in_review')) OR
     (OLD.status = 'in_review' AND NEW.status IN ('approved', 'rejected')) OR
     (OLD.status = 'approved' AND NEW.status IN ('published', 'draft')) OR
     (OLD.status = 'rejected' AND NEW.status IN ('draft')) THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid forge draft transition: % -> %', OLD.status, NEW.status;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER forge_drafts_status_transition
  BEFORE UPDATE OF status ON forge_drafts
  FOR EACH ROW EXECUTE FUNCTION forge_validate_draft_transition();

CREATE TABLE forge_reviews (
  review_id TEXT PRIMARY KEY CHECK (review_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  draft_id TEXT NOT NULL REFERENCES forge_drafts(draft_id) ON DELETE CASCADE,
  package_sha256 TEXT NOT NULL CHECK (package_sha256 ~ '^[0-9a-f]{64}$'),
  reviewer_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason TEXT NULL CHECK (decision <> 'rejected' OR (reason IS NOT NULL AND char_length(btrim(reason)) > 0)),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
CREATE INDEX forge_reviews_draft_decided_idx ON forge_reviews(draft_id, decided_at DESC);

-- Review rows are audit evidence: insert-only. A new decision supersedes
-- an old one by insertion, never by rewriting history.
CREATE OR REPLACE FUNCTION forge_reviews_immutable() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'forge reviews are immutable audit rows; insert a new decision instead';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER forge_reviews_no_update
  BEFORE UPDATE OR DELETE ON forge_reviews
  FOR EACH ROW EXECUTE FUNCTION forge_reviews_immutable();

REVOKE ALL ON forge_drafts FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE ON forge_drafts TO modula_api, modula_worker;
REVOKE ALL ON forge_reviews FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT ON forge_reviews TO modula_api, modula_worker;
-- Backup coverage: the ledger-security suite requires every table to be
-- SELECT-readable by modula_backup (096 pattern).
GRANT SELECT ON forge_drafts, forge_reviews TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '107')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
