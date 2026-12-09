-- 170_company_pages: Company Pages (design ~/workspace/company-pages/DESIGN.md
-- sections 1-6; decisions 2026-12-09 00:22 + 01:05).
--
-- A page is a state of an identity, not a new object: greenfield_pages is a
-- 1:1 extension row on an actors row of kind organisation|team (the PK is
-- the one-page-per-identity rule, Q7). Ownership is always read from
-- actors.account_id; no page table stores an account as owner, so an
-- identity transfer can never leave page state pointing at the wrong owner.
--
-- Roles (section 2.1) are permissions held by a person's PRIMARY personal
-- actor and terminate at a human account; they are deleted inside the
-- identity-transfer accept transaction (section 4.2). Affiliations
-- (section 2.2) are dual-consent display facts that confer no permissions;
-- they survive a transfer, while pending invites are cancelled there.
--
-- verifiedOrganisation is NOT stored anywhere: it is derived at read time
-- from the current owner's P19 organisation verification (section 4.3),
-- exactly the basis the ceo badge evaluation checks, and it gates public
-- affiliation display (section 2.3).
--
-- No sequences. Atlas: R-pages, R-page-roles and R-page-affiliations in
-- tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_pages (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id),
  category TEXT NOT NULL CHECK (category IN ('company', 'brand', 'publication', 'community', 'creator')),
  about TEXT,
  links JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(links) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_page_roles (
  page_actor_id TEXT NOT NULL REFERENCES actors(id),
  person_actor_id TEXT NOT NULL REFERENCES actors(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'editor')),
  granted_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (page_actor_id, person_actor_id)
);
CREATE INDEX greenfield_page_roles_person_idx
  ON greenfield_page_roles (person_actor_id, page_actor_id);

CREATE TABLE greenfield_page_affiliations (
  affiliation_id UUID PRIMARY KEY,
  page_actor_id TEXT NOT NULL REFERENCES actors(id),
  person_actor_id TEXT NOT NULL REFERENCES actors(id),
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('invited', 'active', 'declined', 'revoked')),
  invited_by TEXT NOT NULL CHECK (invited_by IN ('page', 'person')),
  person_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  page_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accepted_at TIMESTAMPTZ
);
-- One non-terminal (invited or active) affiliation per (page, person).
CREATE UNIQUE INDEX greenfield_page_affiliations_one_open
  ON greenfield_page_affiliations (page_actor_id, person_actor_id)
  WHERE state IN ('invited', 'active');
CREATE INDEX greenfield_page_affiliations_person_idx
  ON greenfield_page_affiliations (person_actor_id, state);
CREATE INDEX greenfield_page_affiliations_page_idx
  ON greenfield_page_affiliations (page_actor_id, state);

REVOKE ALL ON greenfield_pages, greenfield_page_roles, greenfield_page_affiliations FROM PUBLIC, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_pages, greenfield_page_roles, greenfield_page_affiliations TO modula_api;
GRANT SELECT ON greenfield_pages, greenfield_page_roles, greenfield_page_affiliations TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '170')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
