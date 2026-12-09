-- Rollback for 170_company_pages: drop the page, role and affiliation
-- tables and restore schema version 169. Page state exists only from
-- migration 170 onward, so nothing needs converting back.

DROP TABLE IF EXISTS greenfield_page_affiliations;
DROP TABLE IF EXISTS greenfield_page_roles;
DROP TABLE IF EXISTS greenfield_pages;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '169')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
