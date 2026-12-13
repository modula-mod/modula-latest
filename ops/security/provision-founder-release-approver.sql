\set ON_ERROR_STOP on
\if :{?founder_account_id}
\else
  \echo 'founder_account_id is required'
  SELECT 1 / 0;
\endif
\getenv founder_password MODULA_RELEASE_APPROVER_FOUNDER_PASSWORD
\if :{?founder_password}
\else
  \echo 'MODULA_RELEASE_APPROVER_FOUNDER_PASSWORD is required from the secret source'
  SELECT 1 / 0;
\endif

BEGIN;
SELECT (
  SELECT pg_catalog.count(*) = 1
  FROM public.greenfield_accounts AS account
  JOIN public.greenfield_auth_identities AS email
    ON email.account_id = account.account_id
  WHERE account.account_id = :'founder_account_id'
    AND account.primary_handle = 'modula.digital'
    AND account.status = 'active'
    AND email.kind = 'email'
    AND email.verified_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.greenfield_authentication_methods AS method
      WHERE method.account_id = account.account_id
        AND method.method_type IN ('totp', 'passkey') AND method.state = 'active'
    )
    AND EXISTS (
      SELECT 1 FROM public.greenfield_publisher_release_authority_principals AS grantor
      WHERE grantor.account_id = account.account_id AND grantor.active
        AND grantor.authority = 'SIGNING_AUTHORIZATION_AUTHORITY'
        AND grantor.database_role = 'r3a2_signing_authorization_authority_andrei'::NAME
    )
) AS approver_eligible \gset
\if :approver_eligible
\else
  \echo 'Founder approver must be active, email verified, strong-authenticated, and bound to the Andrei grantor role'
  SELECT 1 / 0;
\endif

SELECT pg_catalog.format(
  'CREATE ROLE %I LOGIN PASSWORD %L NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  'r2_release_approver_founder', :'founder_password'
) WHERE NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'r2_release_approver_founder'
) \gexec

SELECT NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_auth_members AS membership
  JOIN pg_catalog.pg_roles AS role ON role.oid = membership.member OR role.oid = membership.roleid
  WHERE role.rolname = 'r2_release_approver_founder'
) AS role_isolated \gset
\if :role_isolated
\else
  \echo 'Founder approver role has inherited or granted memberships'
  SELECT 1 / 0;
\endif

ALTER ROLE r2_release_approver_founder NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT NOT EXISTS (
  SELECT 1 FROM public.greenfield_publisher_release_authority_principals
  WHERE database_role = 'r2_release_approver_founder'::NAME AND authority = 'RELEASE_APPROVER'
) AS fresh_binding \gset
\if :fresh_binding
  -- Never rotate credentials for an already-bound production actor.
  ALTER ROLE r2_release_approver_founder PASSWORD :'founder_password';
\endif
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO r2_release_approver_founder', pg_catalog.current_database()) \gexec
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM r2_release_approver_founder;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM r2_release_approver_founder;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM r2_release_approver_founder;
REVOKE CREATE ON SCHEMA public FROM r2_release_approver_founder;
GRANT USAGE ON SCHEMA public TO r2_release_approver_founder;
GRANT EXECUTE ON FUNCTION public.greenfield_release_approver_record_authenticated(TEXT,TEXT,TEXT,TEXT),
  public.greenfield_release_approver_invalidate_authenticated(TEXT,TEXT,TEXT)
  TO r2_release_approver_founder;

WITH bound AS (
  INSERT INTO public.greenfield_publisher_release_authority_principals
    (database_role, authority, account_id, active, granted_at, revoked_at)
  VALUES ('r2_release_approver_founder', 'RELEASE_APPROVER', :'founder_account_id', TRUE,
    pg_catalog.clock_timestamp(), NULL)
  ON CONFLICT (database_role, authority) DO NOTHING
  RETURNING database_role, account_id
)
INSERT INTO public.greenfield_release_approver_principal_events
  (database_role, account_id, event_type, actor_database_role)
SELECT database_role, account_id, 'BOUND', SESSION_USER::NAME FROM bound;

SELECT EXISTS (
  SELECT 1 FROM public.greenfield_publisher_release_authority_principals
  WHERE database_role = 'r2_release_approver_founder'::NAME
    AND authority = 'RELEASE_APPROVER'
    AND account_id = :'founder_account_id' AND active AND revoked_at IS NULL
) AS principal_bound \gset
\if :principal_bound
\else
  \echo 'Existing founder approver principal is revoked or bound to another account'
  SELECT 1 / 0;
\endif
COMMIT;
