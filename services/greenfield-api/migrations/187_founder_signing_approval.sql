-- Scoped founder dual-role approval for first-party Modula releases. The grantor
-- and approver still use distinct non-inheriting database principals. This
-- policy changes only their account-level separation; creator/requester,
-- grant, identity, runner, verifier and publication checks remain enforced.
CREATE FUNCTION public.greenfield_signing_approval_separation_satisfied(
  requested_job_id TEXT, requested_grant_id TEXT
) RETURNS BOOLEAN LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.greenfield_publisher_release_jobs AS job
    JOIN public.greenfield_publisher_signing_grants AS signing_grant
      ON signing_grant.grant_id = requested_grant_id
     AND (job.signing_grant_id IS NULL OR signing_grant.grant_id = job.signing_grant_id)
     AND signing_grant.publisher_id = job.publisher_id
    WHERE job.job_id = requested_job_id
      AND job.approved_by_account_id IS NOT NULL
      AND (
        job.approved_by_account_id <> signing_grant.granted_by_account_id
        OR (
          job.publisher_id = 'modula'
          AND signing_grant.first_party_authorized
          AND signing_grant.granted_by_database_role = 'r3a2_signing_authorization_authority_andrei'::NAME
          AND job.approved_by_account_id = signing_grant.granted_by_account_id
          AND job.approved_by_account_id <> job.created_by_account_id
          AND (job.sign_requested_by_account_id IS NULL
               OR job.approved_by_account_id <> job.sign_requested_by_account_id)
          AND EXISTS (
            SELECT 1 FROM public.greenfield_accounts AS founder
            WHERE founder.account_id = job.approved_by_account_id
              AND founder.primary_handle = 'modula.digital' AND founder.status = 'active'
          )
          AND EXISTS (
            SELECT 1 FROM public.greenfield_publishers AS publisher
            WHERE publisher.publisher_id = job.publisher_id
              AND publisher.trust_level = 'firstParty'
              AND publisher.status = 'verified' AND publisher.revoked_at IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM public.greenfield_publisher_release_authority_principals AS principal
            WHERE principal.database_role = 'r2_release_approver_founder'::NAME
              AND principal.authority = 'RELEASE_APPROVER'
              AND principal.account_id = job.approved_by_account_id
              AND principal.active AND principal.revoked_at IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM public.greenfield_release_approval_decisions AS decision
            WHERE decision.job_id = job.job_id
              AND decision.candidate_sha256 = job.approval_sha256
              AND decision.candidate_sha256 = job.approval_candidate_sha256
              AND decision.actor_account_id = job.approved_by_account_id
              AND decision.actor_database_role = 'r2_release_approver_founder'::NAME
              AND decision.decision_source = 'GOVERNANCE_DECISION'
          )
        )
      )
  );
$$;
REVOKE ALL ON FUNCTION public.greenfield_signing_approval_separation_satisfied(TEXT,TEXT)
  FROM PUBLIC, modula_worker;
GRANT EXECUTE ON FUNCTION public.greenfield_signing_approval_separation_satisfied(TEXT,TEXT)
  TO modula_api;

CREATE OR REPLACE FUNCTION public.greenfield_signing_job_authorized(requested_job_id TEXT)
RETURNS BOOLEAN LANGUAGE SQL VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.greenfield_publisher_release_jobs AS job
    JOIN public.greenfield_publisher_signing_grants AS signing_grant
      ON signing_grant.grant_id = job.signing_grant_id
     AND signing_grant.publisher_id = job.publisher_id
     AND signing_grant.account_id = job.sign_requested_by_account_id
     AND signing_grant.state = 'ACTIVE' AND signing_grant.closed_at IS NULL
     AND signing_grant.valid_from <= pg_catalog.clock_timestamp()
     AND signing_grant.valid_until > pg_catalog.clock_timestamp()
    JOIN public.greenfield_developer_products AS product
      ON product.product_id = job.module_id
     AND product.publisher_id = job.publisher_id
     AND product.state = 'ACTIVE'
     AND product.signing_epoch = job.signing_product_epoch
    JOIN public.greenfield_publishers AS publisher
      ON publisher.publisher_id = job.publisher_id
     AND publisher.status = 'verified' AND publisher.revoked_at IS NULL
    JOIN public.greenfield_publisher_namespaces AS namespace
      ON namespace.namespace = pg_catalog.split_part(job.module_id, '.', 1) || '.' || pg_catalog.split_part(job.module_id, '.', 2)
     AND namespace.publisher_id = job.publisher_id
     AND namespace.verified_at IS NOT NULL AND namespace.revoked_at IS NULL
    JOIN public.greenfield_developer_profiles AS profile
      ON profile.account_id = job.sign_requested_by_account_id AND profile.status = 'ACTIVE'
    JOIN public.greenfield_developer_programme_memberships AS programme
      ON programme.account_id = job.sign_requested_by_account_id
     AND programme.organisation_id IS NULL AND programme.state = 'ACTIVE'
    WHERE job.job_id = requested_job_id
      AND job.signing_request_id IS NOT NULL
      AND job.approved_by_account_id IS NOT NULL
      AND job.approved_by_account_id <> job.sign_requested_by_account_id
      AND job.approved_by_account_id <> job.created_by_account_id
      AND public.greenfield_signing_approval_separation_satisfied(job.job_id, signing_grant.grant_id)
      AND (
        (publisher.trust_level = 'firstParty' AND signing_grant.first_party_authorized
          AND namespace.namespace = 'digital.modula')
        OR (publisher.trust_level IN ('verifiedPublisher', 'reviewedCommunity')
          AND NOT signing_grant.first_party_authorized
          AND NOT public.greenfield_signing_reserved_module(job.module_id))
      )
      AND EXISTS (
        SELECT 1 FROM public.greenfield_publisher_owners AS owner
        WHERE owner.publisher_id = job.publisher_id AND (
          owner.account_id = job.sign_requested_by_account_id OR EXISTS (
            SELECT 1 FROM public.greenfield_developer_organisation_memberships AS owner_member
            WHERE owner_member.organisation_id = owner.organisation_id
              AND owner_member.account_id = job.sign_requested_by_account_id
              AND owner_member.state = 'ACTIVE'
              AND owner_member.role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER')
          )
        )
      )
      AND (product.owner_account_id = job.sign_requested_by_account_id OR EXISTS (
        SELECT 1 FROM public.greenfield_developer_organisation_memberships AS product_member
        WHERE product_member.organisation_id = product.owner_organisation_id
          AND product_member.account_id = job.sign_requested_by_account_id
          AND product_member.state = 'ACTIVE'
          AND product_member.role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER')
      ))
      AND EXISTS (
        SELECT 1 FROM public.greenfield_developer_source_connections AS source
        WHERE source.product_id = product.product_id
          AND source.provider = 'github' AND source.state = 'ACTIVE'
          AND source.signing_verified_at IS NOT NULL
          AND pg_catalog.lower(source.repository) IN (
            pg_catalog.lower(job.source_repository),
            'https://github.com/' || pg_catalog.lower(job.source_repository),
            'https://github.com/' || pg_catalog.lower(job.source_repository) || '.git'
          )
      )
  );
$$;

-- A fresh deployment must bind the founder approver to its own role before
-- founder approval is usable. The role has no direct table privileges.
INSERT INTO public.schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = pg_catalog.now();
