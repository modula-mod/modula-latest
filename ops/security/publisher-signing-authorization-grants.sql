\set ON_ERROR_STOP on
\if :{?grantor_andrei_role}
\else
  \echo 'grantor_andrei_role is required'
  \quit 2
\endif
\if :{?grantor_muse_role}
\else
  \echo 'grantor_muse_role is required'
  \quit 2
\endif
\if :{?grantor_andrei_account_id}
\else
  \echo 'grantor_andrei_account_id is required'
  \quit 2
\endif
\if :{?grantor_muse_account_id}
\else
  \echo 'grantor_muse_account_id is required'
  \quit 2
\endif

BEGIN;
SET LOCAL modula.grantor_one_role = :'grantor_andrei_role';
SET LOCAL modula.grantor_two_role = :'grantor_muse_role';
SET LOCAL modula.grantor_one_account = :'grantor_andrei_account_id';
SET LOCAL modula.grantor_two_account = :'grantor_muse_account_id';

DO $$
DECLARE
  role_one NAME := pg_catalog.current_setting('modula.grantor_one_role')::NAME;
  role_two NAME := pg_catalog.current_setting('modula.grantor_two_role')::NAME;
  account_one TEXT := pg_catalog.current_setting('modula.grantor_one_account');
  account_two TEXT := pg_catalog.current_setting('modula.grantor_two_account');
BEGIN
  IF role_one = role_two OR account_one = account_two
    OR role_one IN ('modula_api', 'modula_worker', 'modula_migrator', 'modula_backup')
    OR role_two IN ('modula_api', 'modula_worker', 'modula_migrator', 'modula_backup') THEN
    RAISE EXCEPTION 'grantor accounts and database principals must be separate';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_one)
    OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_two)
    OR NOT EXISTS (SELECT 1 FROM public.greenfield_accounts WHERE account_id = account_one)
    OR NOT EXISTS (SELECT 1 FROM public.greenfield_accounts WHERE account_id = account_two) THEN
    RAISE EXCEPTION 'grantor roles and accounts must exist before provisioning';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN (role_one, role_two)
      AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'grantor roles must be restricted';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    WHERE membership.member IN (
      SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN (role_one, role_two)
    )
  ) THEN
    RAISE EXCEPTION 'grantor roles must not inherit any other role';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles AS other_role
    WHERE other_role.rolname <> role_one
      AND other_role.rolname <> role_two
      AND (pg_catalog.pg_has_role(role_one, other_role.oid, 'member')
        OR pg_catalog.pg_has_role(role_two, other_role.oid, 'member'))
      AND other_role.rolname IN (
        'modula_api', 'modula_worker', 'modula_migrator', 'modula_backup',
        'r2_signing_runner', 'r2_release_approver', 'r2_trust_verifier',
        'r2_publication_authority', 'r3a_publisher_trust_authority',
        'r3a2_signing_identity_authority', 'r3a2_quarantine_authority',
        'r3a3_revocation_authority'
      )
  ) OR pg_catalog.pg_has_role(role_one, role_two, 'member')
    OR pg_catalog.pg_has_role(role_two, role_one, 'member') THEN
    RAISE EXCEPTION 'grantor roles must not inherit another authority';
  END IF;
END;
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"grantor_andrei_role", :"grantor_muse_role";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM :"grantor_andrei_role", :"grantor_muse_role";
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM :"grantor_andrei_role", :"grantor_muse_role";
REVOKE CREATE ON SCHEMA public FROM :"grantor_andrei_role", :"grantor_muse_role";
GRANT USAGE ON SCHEMA public TO :"grantor_andrei_role", :"grantor_muse_role";
GRANT EXECUTE ON FUNCTION public.greenfield_signing_grant_issue(TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT),
  public.greenfield_signing_grant_change(TEXT, TEXT, TEXT, TEXT),
  public.greenfield_signing_grant_expire_due(TEXT, TEXT)
  TO :"grantor_andrei_role", :"grantor_muse_role";

INSERT INTO public.greenfield_publisher_release_authority_principals (
  database_role, authority, account_id, active, granted_at, revoked_at
) VALUES
  (:'grantor_andrei_role', 'SIGNING_AUTHORIZATION_AUTHORITY', :'grantor_andrei_account_id', TRUE, pg_catalog.clock_timestamp(), NULL),
  (:'grantor_muse_role', 'SIGNING_AUTHORIZATION_AUTHORITY', :'grantor_muse_account_id', TRUE, pg_catalog.clock_timestamp(), NULL)
ON CONFLICT (database_role, authority) DO NOTHING;

-- Re-running provisioning must never rebind an operator or reactivate a
-- revoked principal. A mismatch aborts this transaction instead.
SELECT 1 / (SELECT CASE WHEN pg_catalog.count(*) = 2 THEN 1 ELSE 0 END
  FROM public.greenfield_publisher_release_authority_principals
  WHERE active AND revoked_at IS NULL
    AND (database_role, authority, account_id) IN (
      (:'grantor_andrei_role', 'SIGNING_AUTHORIZATION_AUTHORITY', :'grantor_andrei_account_id'),
      (:'grantor_muse_role', 'SIGNING_AUTHORIZATION_AUTHORITY', :'grantor_muse_account_id')
    )) AS grantor_principal_assertion;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM :"grantor_andrei_role", :"grantor_muse_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM :"grantor_andrei_role", :"grantor_muse_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM :"grantor_andrei_role", :"grantor_muse_role";

DO $$
DECLARE role_name NAME;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    pg_catalog.current_setting('modula.grantor_one_role')::NAME,
    pg_catalog.current_setting('modula.grantor_two_role')::NAME
  ] LOOP
    IF pg_catalog.has_table_privilege(role_name, 'public.greenfield_publisher_signing_grants', 'INSERT, UPDATE, DELETE')
      OR pg_catalog.has_table_privilege(role_name, 'public.greenfield_publisher_signing_grant_events', 'INSERT, UPDATE, DELETE')
      OR pg_catalog.has_function_privilege(role_name, 'public.greenfield_signing_runner_claim(text,integer)', 'EXECUTE')
      OR pg_catalog.has_function_privilege(role_name, 'public.greenfield_release_approver_record(text,text,text,text,text)', 'EXECUTE')
      OR pg_catalog.has_function_privilege(role_name, 'public.greenfield_publication_authority_publish_next()', 'EXECUTE') THEN
      RAISE EXCEPTION 'grantor role has an unexpected signing or publication capability';
    END IF;
  END LOOP;
END;
$$;

COMMIT;
