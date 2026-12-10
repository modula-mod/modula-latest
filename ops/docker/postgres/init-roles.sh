#!/bin/bash
set -euo pipefail
: "${MODULA_MIGRATOR_PASSWORD:?}"
: "${MODULA_API_PASSWORD:?}"
: "${MODULA_WORKER_PASSWORD:?}"
: "${MODULA_READONLY_PASSWORD:?}"
: "${MODULA_BACKUP_PASSWORD:?}"
: "${MODULA_SIGNING_RUNNER_PASSWORD:?}"
: "${MODULA_RELEASE_APPROVER_PASSWORD:?}"
: "${MODULA_TRUST_VERIFIER_PASSWORD:?}"
: "${MODULA_PUBLICATION_AUTHORITY_PASSWORD:?}"
: "${MODULA_PUBLISHER_TRUST_AUTHORITY_PASSWORD:?}"
: "${MODULA_SIGNING_IDENTITY_AUTHORITY_PASSWORD:?}"
: "${MODULA_QUARANTINE_AUTHORITY_PASSWORD:?}"
: "${MODULA_REVOCATION_AUTHORITY_PASSWORD:?}"
: "${MODULA_SIGNING_GRANTOR_ANDREI_PASSWORD:?}"
: "${MODULA_SIGNING_GRANTOR_MUSE_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
-- Read secrets from the environment into psql variables. Quoted substitutions
-- and format(%L) prevent password text from becoming executable SQL.
\getenv target_database POSTGRES_DB
\getenv migrator_password MODULA_MIGRATOR_PASSWORD
\getenv api_password MODULA_API_PASSWORD
\getenv worker_password MODULA_WORKER_PASSWORD
\getenv readonly_password MODULA_READONLY_PASSWORD
\getenv backup_password MODULA_BACKUP_PASSWORD
\getenv runner_password MODULA_SIGNING_RUNNER_PASSWORD
\getenv approver_password MODULA_RELEASE_APPROVER_PASSWORD
\getenv verifier_password MODULA_TRUST_VERIFIER_PASSWORD
\getenv publication_password MODULA_PUBLICATION_AUTHORITY_PASSWORD
\getenv trust_password MODULA_PUBLISHER_TRUST_AUTHORITY_PASSWORD
\getenv identity_password MODULA_SIGNING_IDENTITY_AUTHORITY_PASSWORD
\getenv quarantine_password MODULA_QUARANTINE_AUTHORITY_PASSWORD
\getenv revocation_password MODULA_REVOCATION_AUTHORITY_PASSWORD
\getenv grantor_andrei_password MODULA_SIGNING_GRANTOR_ANDREI_PASSWORD
\getenv grantor_muse_password MODULA_SIGNING_GRANTOR_MUSE_PASSWORD

SELECT pg_catalog.format('CREATE ROLE %I LOGIN PASSWORD %L', credential.role_name, credential.secret)
FROM (VALUES
  ('modula_migrator', :'migrator_password'),
  ('modula_api', :'api_password'),
  ('modula_worker', :'worker_password'),
  ('modula_readonly', :'readonly_password'),
  ('modula_backup', :'backup_password'),
  ('r2_signing_runner', :'runner_password'),
  ('r2_release_approver', :'approver_password'),
  ('r2_trust_verifier', :'verifier_password'),
  ('r2_publication_authority', :'publication_password'),
  ('r3a_publisher_trust_authority', :'trust_password'),
  ('r3a2_signing_identity_authority', :'identity_password'),
  ('r3a2_quarantine_authority', :'quarantine_password'),
  ('r3a3_revocation_authority', :'revocation_password'),
  ('r3a2_signing_authorization_authority_andrei', :'grantor_andrei_password'),
  ('r3a2_signing_authorization_authority_muse', :'grantor_muse_password')
) AS credential(role_name, secret)
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = credential.role_name)
\gexec

ALTER ROLE modula_migrator NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
ALTER ROLE modula_api NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER ROLE modula_readonly NOSUPERUSER NOCREATEDB NOCREATEROLE;
-- Backup must read FORCE RLS tables (e.g. post_saves) for pg_dump.
ALTER ROLE modula_backup NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
ALTER ROLE modula_worker NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER ROLE r2_signing_runner NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r2_release_approver NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r2_trust_verifier NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r2_publication_authority NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a_publisher_trust_authority NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a2_signing_identity_authority NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a2_quarantine_authority NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a3_revocation_authority NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a2_signing_authorization_authority_andrei NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a2_signing_authorization_authority_muse NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT CONNECT ON DATABASE :"target_database" TO
  modula_migrator, modula_api, modula_readonly, modula_backup, modula_worker,
  r2_signing_runner, r2_release_approver, r2_trust_verifier, r2_publication_authority,
  r3a_publisher_trust_authority, r3a2_signing_identity_authority,
  r3a2_quarantine_authority, r3a3_revocation_authority,
  r3a2_signing_authorization_authority_andrei, r3a2_signing_authorization_authority_muse;
GRANT ALL ON SCHEMA public TO modula_migrator;
GRANT CREATE ON SCHEMA public TO modula_migrator;
ALTER DATABASE :"target_database" OWNER TO modula_migrator;
SQL
