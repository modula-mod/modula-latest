\set ON_ERROR_STOP on
\getenv grantor_andrei_password MODULA_SIGNING_GRANTOR_ANDREI_PASSWORD
\getenv grantor_muse_password MODULA_SIGNING_GRANTOR_MUSE_PASSWORD
\if :{?grantor_andrei_password}
\else
  \echo 'MODULA_SIGNING_GRANTOR_ANDREI_PASSWORD is required from the secret source'
  SELECT 1 / 0;
\endif
\if :{?grantor_muse_password}
\else
  \echo 'MODULA_SIGNING_GRANTOR_MUSE_PASSWORD is required from the secret source'
  SELECT 1 / 0;
\endif

BEGIN;
SELECT pg_catalog.format(
  'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  'r3a2_signing_authorization_authority_andrei', :'grantor_andrei_password'
) WHERE NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'r3a2_signing_authorization_authority_andrei'
) \gexec
SELECT pg_catalog.format(
  'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  'r3a2_signing_authorization_authority_muse', :'grantor_muse_password'
) WHERE NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'r3a2_signing_authorization_authority_muse'
) \gexec
ALTER ROLE r3a2_signing_authorization_authority_andrei
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE r3a2_signing_authorization_authority_muse
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO %I, %I',
  pg_catalog.current_database(),
  'r3a2_signing_authorization_authority_andrei',
  'r3a2_signing_authorization_authority_muse'
) \gexec
COMMIT;
