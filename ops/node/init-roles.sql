-- Core GreenField roles the migration chain references in policies/grants.
-- Testnet node: NOLOGIN, no passwords, no authority services. The API and
-- worker connect as the node-local database owner inside the private
-- compose network; restricted login roles are a pre-public hardening step.
DO $$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['modula_migrator','modula_api','modula_worker','modula_readonly','modula_backup'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE', role_name);
    END IF;
  END LOOP;
END $$;
