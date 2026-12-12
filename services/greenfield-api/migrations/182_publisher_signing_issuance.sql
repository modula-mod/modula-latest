-- Publisher-scoped signing authority. Historical per-product authorizations in
-- migration 091 remain intact but are no longer an online-signing capability
-- once the API and runner are cut over to this authority.

-- Historical completed releases remain readable. An in-flight job that was
-- signed under the old per-product authority has no publisher grant episode;
-- require explicit disposition before changing the enforcement boundary.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM public.greenfield_publisher_release_jobs
    WHERE signing_request_id IS NOT NULL
      AND state IN ('signing', 'signature_pending_verification', 'signature_verified',
        'ready_for_review', 'publishing')
  ) THEN
    RAISE EXCEPTION 'migration 182 requires disposition of in-flight legacy signing jobs before cutover'
      USING ERRCODE = '55000';
  END IF;
END $$;

-- Capacity for future independent human release approvers. These are handle
-- reservations only: no accounts, mailboxes, credentials or approval roles
-- are created. A named human must later claim a slot and verify their own
-- email and strong authentication.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM public.greenfield_handles AS claimed
    WHERE claimed.status = 'active'
      AND claimed.handle IN (
        SELECT 'modula-approver-' || pg_catalog.lpad(slot::TEXT, 2, '0')
        FROM pg_catalog.generate_series(1, 15) AS slot
      )
  ) OR EXISTS (
    SELECT 1 FROM public.greenfield_reserved_handles AS prior
    WHERE prior.handle IN (
      SELECT 'modula-approver-' || pg_catalog.lpad(slot::TEXT, 2, '0')
      FROM pg_catalog.generate_series(1, 15) AS slot
    ) AND prior.reason <> 'signing-approver-slot:unassigned'
  ) THEN
    RAISE EXCEPTION 'a reserved signing approver handle is already claimed' USING ERRCODE = '23505';
  END IF;
END $$;
INSERT INTO public.greenfield_reserved_handles (handle, reason)
SELECT 'modula-approver-' || pg_catalog.lpad(slot::TEXT, 2, '0'),
  'signing-approver-slot:unassigned'
FROM pg_catalog.generate_series(1, 15) AS slot
ON CONFLICT (handle) DO NOTHING;

ALTER TABLE public.greenfield_publisher_release_authority_principals
  DROP CONSTRAINT greenfield_publisher_release_authority_principals_authority_check,
  DROP CONSTRAINT greenfield_publisher_release_authority_principals_account_check;
ALTER TABLE public.greenfield_publisher_release_authority_principals
  ADD CONSTRAINT greenfield_publisher_release_authority_principals_authority_check CHECK (authority IN (
    'RELEASE_APPROVER', 'SIGNING_RUNNER', 'TRUST_VERIFIER', 'PUBLICATION_AUTHORITY',
    'PUBLISHER_TRUST_AUTHORITY', 'SIGNING_IDENTITY_AUTHORITY', 'QUARANTINE_AUTHORITY',
    'REVOCATION_AUTHORITY', 'SIGNING_AUTHORIZATION_AUTHORITY'
  )),
  ADD CONSTRAINT greenfield_publisher_release_authority_principals_account_check CHECK (
    (authority IN (
      'RELEASE_APPROVER', 'PUBLICATION_AUTHORITY', 'PUBLISHER_TRUST_AUTHORITY',
      'SIGNING_IDENTITY_AUTHORITY', 'QUARANTINE_AUTHORITY', 'REVOCATION_AUTHORITY',
      'SIGNING_AUTHORIZATION_AUTHORITY'
    )) = (account_id IS NOT NULL)
  );

ALTER TABLE public.greenfield_developer_source_connections
  ADD COLUMN signing_challenge TEXT NOT NULL DEFAULT pg_catalog.gen_random_uuid()::TEXT,
  ADD COLUMN signing_verified_at TIMESTAMPTZ,
  ADD COLUMN signing_verified_by_account_id TEXT REFERENCES public.greenfield_accounts(account_id),
  ADD COLUMN signing_verification_evidence JSONB CHECK (
    signing_verification_evidence IS NULL OR (
      pg_catalog.jsonb_typeof(signing_verification_evidence) = 'object'
      AND pg_catalog.strpos(pg_catalog.upper(signing_verification_evidence::TEXT), 'PRIVATE KEY') = 0
    )
  ),
  ADD CONSTRAINT greenfield_source_signing_verification_complete CHECK (
    (signing_verified_at IS NULL AND signing_verified_by_account_id IS NULL AND signing_verification_evidence IS NULL)
    OR (signing_verified_at IS NOT NULL AND signing_verified_by_account_id IS NOT NULL AND signing_verification_evidence IS NOT NULL)
  );

ALTER TABLE public.greenfield_developer_products
  ADD COLUMN signing_epoch BIGINT NOT NULL DEFAULT 0 CHECK (signing_epoch >= 0);

ALTER TABLE public.greenfield_publisher_release_jobs
  ADD COLUMN signing_grant_id TEXT,
  ADD COLUMN signing_product_epoch BIGINT;

CREATE TABLE public.greenfield_product_governance_requests (
  request_id TEXT PRIMARY KEY CHECK (request_id ~ '^pgr_[0-9a-f-]{36}$'),
  product_id TEXT NOT NULL REFERENCES public.greenfield_developer_products(product_id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('ACTIVATE', 'SUSPEND', 'TRANSFER')),
  requester_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id),
  recipient_account_id TEXT REFERENCES public.greenfield_accounts(account_id),
  recipient_accepted_at TIMESTAMPTZ,
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'APPROVED', 'REJECTED')),
  reason TEXT NOT NULL CHECK (pg_catalog.length(reason) BETWEEN 8 AND 1000),
  operator_account_id TEXT REFERENCES public.greenfield_accounts(account_id),
  operator_database_role NAME,
  created_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  CHECK ((action = 'TRANSFER') = (recipient_account_id IS NOT NULL)),
  CHECK ((state = 'PENDING') = (decided_at IS NULL)),
  CHECK ((state = 'PENDING') = (operator_account_id IS NULL)),
  CHECK ((state = 'PENDING') = (operator_database_role IS NULL)),
  CHECK (recipient_accepted_at IS NULL OR action = 'TRANSFER')
);
CREATE UNIQUE INDEX greenfield_product_governance_one_pending_idx
  ON public.greenfield_product_governance_requests(product_id) WHERE state = 'PENDING';

CREATE TABLE public.greenfield_programme_governance_events (
  event_id TEXT PRIMARY KEY CHECK (event_id ~ '^pmge_[0-9a-f-]{36}$'),
  account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id),
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'PAST_DUE', 'SUSPENDED', 'TERMINATED')),
  actor_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id),
  actor_database_role NAME NOT NULL,
  reason TEXT NOT NULL CHECK (pg_catalog.length(reason) BETWEEN 8 AND 1000),
  occurred_at TIMESTAMPTZ NOT NULL,
  CHECK (account_id <> actor_account_id)
);
CREATE FUNCTION public.greenfield_programme_event_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'programme governance events are append-only' USING ERRCODE = '42501';
  END IF;
  IF NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY')
     OR NEW.actor_account_id IS DISTINCT FROM public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY')
     OR NEW.actor_database_role IS DISTINCT FROM SESSION_USER::NAME THEN
    RAISE EXCEPTION 'programme event has no actor authority' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_programme_event_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.greenfield_programme_governance_events
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_programme_event_guard();

CREATE TABLE public.greenfield_publisher_governance_events (
  event_id TEXT PRIMARY KEY CHECK (event_id ~ '^ppge_[0-9a-f-]{36}$'),
  publisher_id TEXT NOT NULL REFERENCES public.greenfield_publishers(publisher_id),
  event_type TEXT NOT NULL CHECK (event_type IN ('publisher_owner_linked', 'namespace_verified')),
  subject_account_id TEXT REFERENCES public.greenfield_accounts(account_id),
  namespace TEXT REFERENCES public.greenfield_publisher_namespaces(namespace),
  actor_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id),
  actor_database_role NAME NOT NULL,
  reason TEXT NOT NULL CHECK (pg_catalog.length(reason) BETWEEN 8 AND 1000),
  occurred_at TIMESTAMPTZ NOT NULL,
  CHECK ((event_type = 'publisher_owner_linked') = (subject_account_id IS NOT NULL)),
  CHECK ((event_type = 'namespace_verified') = (namespace IS NOT NULL)),
  CHECK (subject_account_id IS NULL OR subject_account_id <> actor_account_id)
);
CREATE FUNCTION public.greenfield_publisher_governance_event_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'publisher governance events are append-only' USING ERRCODE = '42501';
  END IF;
  IF NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY')
     OR NEW.actor_account_id IS DISTINCT FROM public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY')
     OR NEW.actor_database_role IS DISTINCT FROM SESSION_USER::NAME THEN
    RAISE EXCEPTION 'publisher governance event has no actor authority' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_publisher_governance_event_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.greenfield_publisher_governance_events
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_publisher_governance_event_guard();

CREATE TABLE public.greenfield_product_governance_events (
  event_id TEXT PRIMARY KEY CHECK (event_id ~ '^pge_[0-9a-f-]{36}$'),
  request_id TEXT REFERENCES public.greenfield_product_governance_requests(request_id),
  product_id TEXT NOT NULL REFERENCES public.greenfield_developer_products(product_id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'product_activation_requested', 'product_activated', 'product_suspension_requested',
    'product_suspended', 'product_transfer_requested', 'product_transfer_accepted',
    'product_transferred', 'product_request_rejected', 'source_signing_verified'
  )),
  actor_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id),
  actor_database_role NAME NOT NULL,
  reason TEXT NOT NULL CHECK (pg_catalog.length(reason) BETWEEN 8 AND 1000),
  details JSONB NOT NULL DEFAULT '{}'::JSONB CHECK (
    pg_catalog.jsonb_typeof(details) = 'object'
    AND pg_catalog.strpos(pg_catalog.upper(details::TEXT), 'PRIVATE KEY') = 0
  ),
  occurred_at TIMESTAMPTZ NOT NULL
  ,CHECK (event_type = 'source_signing_verified' OR request_id IS NOT NULL)
);

CREATE FUNCTION public.greenfield_product_governance_event_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'product governance events are append-only' USING ERRCODE = '42501';
  END IF;
  IF NEW.actor_database_role IS DISTINCT FROM SESSION_USER::NAME
     OR (NEW.event_type IN ('product_activated', 'product_suspended', 'product_transferred', 'product_request_rejected', 'source_signing_verified')
       AND (NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY')
         OR NEW.actor_account_id IS DISTINCT FROM public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY')))
     OR (NEW.event_type IN ('product_activation_requested', 'product_suspension_requested', 'product_transfer_requested', 'product_transfer_accepted')
       AND SESSION_USER::NAME <> 'modula_api'::NAME) THEN
    RAISE EXCEPTION 'product governance event has no actor authority' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_product_governance_event_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.greenfield_product_governance_events
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_product_governance_event_guard();

-- Account deletion is a separate, step-up authenticated terminal lifecycle.
-- Its account-data service may close signing eligibility only while the matching
-- deletion request is actually being processed after the retention window.
CREATE FUNCTION public.greenfield_signing_account_closure_pending(requested_account_id TEXT)
RETURNS BOOLEAN LANGUAGE SQL VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.greenfield_account_data_requests AS request
    JOIN public.greenfield_account_data_request_domains AS core
      ON core.data_request_id = request.data_request_id
     AND core.domain_kind = 'GREENFIELD_CORE' AND core.state = 'PENDING'
    WHERE request.account_id = requested_account_id
      AND request.requested_by_account_id = requested_account_id
      AND request.request_type = 'DELETE' AND request.state = 'DELETING'
      AND request.recent_auth_strength IS NOT NULL AND request.recent_auth_strength <> 'low'
      AND request.not_before <= pg_catalog.clock_timestamp()
      AND request.cancelled_at IS NULL
  );
$$;

CREATE FUNCTION public.greenfield_product_state_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' OR NEW.signing_epoch <> 0 THEN
      RAISE EXCEPTION 'new developer products begin in DRAFT' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state = 'ARCHIVED' AND OLD.state <> 'ARCHIVED'
     AND SESSION_USER::NAME = 'modula_api'::NAME
     AND OLD.owner_account_id IS NOT NULL
     AND NEW.owner_account_id IS NOT DISTINCT FROM OLD.owner_account_id
     AND NEW.owner_organisation_id IS NOT DISTINCT FROM OLD.owner_organisation_id
     AND NEW.publisher_id IS NOT DISTINCT FROM OLD.publisher_id
     AND NEW.signing_epoch IS NOT DISTINCT FROM OLD.signing_epoch
     AND public.greenfield_signing_account_closure_pending(OLD.owner_account_id) THEN
    NEW.signing_epoch := OLD.signing_epoch + 1;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.state IS DISTINCT FROM OLD.state
    OR NEW.owner_account_id IS DISTINCT FROM OLD.owner_account_id
    OR NEW.owner_organisation_id IS DISTINCT FROM OLD.owner_organisation_id
    OR NEW.publisher_id IS DISTINCT FROM OLD.publisher_id
    OR NEW.signing_epoch IS DISTINCT FROM OLD.signing_epoch
  ) AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY') THEN
    RAISE EXCEPTION 'product authority transition requires independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_product_state_guard
  BEFORE INSERT OR UPDATE ON public.greenfield_developer_products
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_product_state_guard();

CREATE FUNCTION public.greenfield_source_signing_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  leaving_verified_source BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.signing_verified_at IS NOT NULL OR NEW.signing_verified_by_account_id IS NOT NULL
       OR NEW.signing_verification_evidence IS NOT NULL THEN
      RAISE EXCEPTION 'new source connections require control verification' USING ERRCODE = '42501';
    END IF;
    NEW.signing_challenge := pg_catalog.gen_random_uuid()::TEXT;
    RETURN NEW;
  END IF;
  IF NEW.source_connection_id IS DISTINCT FROM OLD.source_connection_id
     OR NEW.product_id IS DISTINCT FROM OLD.product_id
     OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'source connection identity and creator cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.signing_verified_at IS NOT NULL AND (
    NEW.repository IS DISTINCT FROM OLD.repository
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.repository_id IS DISTINCT FROM OLD.repository_id
    OR NEW.default_branch IS DISTINCT FROM OLD.default_branch
  ) THEN
    RAISE EXCEPTION 'a verified source must be revoked before its repository or branch changes' USING ERRCODE = '42501';
  END IF;
  leaving_verified_source := OLD.signing_verified_at IS NOT NULL
    AND NEW.state IS DISTINCT FROM OLD.state AND NEW.state <> 'ACTIVE';
  IF leaving_verified_source THEN
    NEW.signing_verified_at := NULL;
    NEW.signing_verified_by_account_id := NULL;
    NEW.signing_verification_evidence := NULL;
    NEW.signing_challenge := pg_catalog.gen_random_uuid()::TEXT;
  END IF;
  IF (
    NEW.signing_verified_at IS DISTINCT FROM OLD.signing_verified_at
    OR NEW.signing_verified_by_account_id IS DISTINCT FROM OLD.signing_verified_by_account_id
    OR NEW.signing_verification_evidence IS DISTINCT FROM OLD.signing_verification_evidence
    OR NEW.signing_challenge IS DISTINCT FROM OLD.signing_challenge
  ) AND NOT leaving_verified_source
    AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY') THEN
    RAISE EXCEPTION 'source signing verification requires independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_source_signing_guard
  BEFORE INSERT OR UPDATE ON public.greenfield_developer_source_connections
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_source_signing_guard();

CREATE FUNCTION public.greenfield_programme_state_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('PENDING', 'NOT_ENROLLED') THEN
      RAISE EXCEPTION 'new programme membership requires review' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.programme_membership_id IS DISTINCT FROM OLD.programme_membership_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id THEN
    RAISE EXCEPTION 'programme membership identity cannot be repointed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state
    AND NOT (OLD.state = 'NOT_ENROLLED' AND NEW.state = 'PENDING')
    AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY') THEN
    RAISE EXCEPTION 'programme activation requires independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_programme_state_guard
  BEFORE INSERT OR UPDATE ON public.greenfield_developer_programme_memberships
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_programme_state_guard();

CREATE FUNCTION public.greenfield_namespace_state_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.verified_at IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'new namespace claims require independent verification' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.namespace IS DISTINCT FROM OLD.namespace THEN
    RAISE EXCEPTION 'a namespace claim cannot be renamed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.verified_at IS DISTINCT FROM OLD.verified_at
    OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
    OR NEW.publisher_id IS DISTINCT FROM OLD.publisher_id
  ) AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY') THEN
    RAISE EXCEPTION 'namespace verification requires independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_namespace_state_guard
  BEFORE INSERT OR UPDATE ON public.greenfield_publisher_namespaces
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_namespace_state_guard();

CREATE FUNCTION public.greenfield_first_party_owner_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  target_publisher TEXT := CASE WHEN TG_OP = 'DELETE' THEN OLD.publisher_id ELSE NEW.publisher_id END;
BEGIN
  IF (EXISTS (SELECT 1 FROM public.greenfield_publishers AS publisher
             WHERE publisher.publisher_id = target_publisher AND publisher.trust_level = 'firstParty')
       OR (TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.greenfield_publishers AS publisher
             WHERE publisher.publisher_id = OLD.publisher_id AND publisher.trust_level = 'firstParty')))
     AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY') THEN
    RAISE EXCEPTION 'first-party owner links require independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
CREATE TRIGGER greenfield_first_party_owner_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.greenfield_publisher_owners
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_first_party_owner_guard();

CREATE FUNCTION public.greenfield_signing_reserved_module(requested_module_id TEXT)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT requested_module_id LIKE 'digital.modula.%'
    OR requested_module_id LIKE 'digital.greenfield.%'
    OR requested_module_id LIKE 'digital.dimon.%'
    OR requested_module_id LIKE 'modula.%'
    OR requested_module_id LIKE 'greenfield.%'
    OR requested_module_id LIKE 'dimon.%';
$$;

CREATE FUNCTION public.greenfield_programme_authority_set(
  requested_actor_id TEXT, requested_account_id TEXT, requested_state TEXT, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY');
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
BEGIN
  IF requested_actor_id IS DISTINCT FROM actor_id OR actor_id = requested_account_id
     OR requested_state NOT IN ('ACTIVE', 'PAST_DUE', 'SUSPENDED', 'TERMINATED')
     OR clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000 THEN
    RAISE EXCEPTION 'programme decision requires an independent operator and reason' USING ERRCODE = '42501';
  END IF;
  UPDATE public.greenfield_developer_programme_memberships
    SET state = requested_state,
        state_reason = clean_reason,
        started_at = CASE WHEN requested_state = 'ACTIVE' THEN observed_now ELSE started_at END,
        ended_at = CASE WHEN requested_state = 'TERMINATED' THEN observed_now ELSE NULL END,
        updated_at = observed_now
    WHERE account_id = requested_account_id AND organisation_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'programme membership not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO public.greenfield_programme_governance_events (
    event_id, account_id, state, actor_account_id, actor_database_role, reason, occurred_at
  ) VALUES ('pmge_' || pg_catalog.gen_random_uuid()::TEXT, requested_account_id,
    requested_state, actor_id, SESSION_USER::NAME, clean_reason, observed_now);
  RETURN requested_state;
END;
$$;

CREATE FUNCTION public.greenfield_publisher_owner_authority_link(
  requested_actor_id TEXT, requested_publisher_id TEXT, requested_account_id TEXT, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY');
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
  owner_id TEXT := pg_catalog.gen_random_uuid()::TEXT;
BEGIN
  IF requested_actor_id IS DISTINCT FROM actor_id OR requested_account_id = actor_id
     OR clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000
     OR requested_account_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.greenfield_publishers AS publisher WHERE publisher.publisher_id = requested_publisher_id)
     OR NOT EXISTS (SELECT 1 FROM public.greenfield_accounts AS account WHERE account.account_id = requested_account_id) THEN
    RAISE EXCEPTION 'publisher owner link has incomplete authority facts' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.greenfield_publisher_owners (
    publisher_owner_id, publisher_id, owner_type, account_id, organisation_id, created_at
  ) VALUES (owner_id, requested_publisher_id, 'ACCOUNT', requested_account_id, NULL, observed_now)
  ON CONFLICT (publisher_id, account_id, organisation_id) DO NOTHING;
  IF FOUND THEN
    INSERT INTO public.greenfield_publisher_governance_events (
      event_id, publisher_id, event_type, subject_account_id, namespace,
      actor_account_id, actor_database_role, reason, occurred_at
    ) VALUES ('ppge_' || pg_catalog.gen_random_uuid()::TEXT, requested_publisher_id,
      'publisher_owner_linked', requested_account_id, NULL,
      actor_id, SESSION_USER::NAME, clean_reason, observed_now);
  END IF;
  RETURN requested_publisher_id || ':' || requested_account_id;
END;
$$;

CREATE FUNCTION public.greenfield_namespace_authority_verify(
  requested_actor_id TEXT, requested_namespace TEXT, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY');
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
BEGIN
  IF requested_actor_id IS DISTINCT FROM actor_id
     OR clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000
     OR EXISTS (
       SELECT 1 FROM public.greenfield_publisher_namespaces AS claim
       JOIN public.greenfield_publishers AS publisher ON publisher.publisher_id = claim.publisher_id
       WHERE claim.namespace = requested_namespace
         AND public.greenfield_signing_reserved_module(claim.namespace || '.module')
         AND publisher.trust_level <> 'firstParty'
     ) THEN
    RAISE EXCEPTION 'namespace verification requires a reason' USING ERRCODE = '22023';
  END IF;
  UPDATE public.greenfield_publisher_namespaces
    SET verification_method = 'operatorReview', verified_at = pg_catalog.clock_timestamp(), revoked_at = NULL
    WHERE namespace = requested_namespace;
  IF NOT FOUND THEN RAISE EXCEPTION 'namespace not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO public.greenfield_publisher_governance_events (
    event_id, publisher_id, event_type, subject_account_id, namespace,
    actor_account_id, actor_database_role, reason, occurred_at
  ) SELECT 'ppge_' || pg_catalog.gen_random_uuid()::TEXT, claim.publisher_id,
      'namespace_verified', NULL, claim.namespace,
      actor_id, SESSION_USER::NAME, clean_reason, pg_catalog.clock_timestamp()
    FROM public.greenfield_publisher_namespaces AS claim
    WHERE claim.namespace = requested_namespace;
  RETURN requested_namespace;
END;
$$;

CREATE FUNCTION public.greenfield_product_governance_request(
  requested_product_id TEXT, requested_actor_id TEXT, requested_action TEXT,
  requested_recipient_id TEXT, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  product_row public.greenfield_developer_products%ROWTYPE;
  request_id TEXT := 'pgr_' || pg_catalog.gen_random_uuid()::TEXT;
  event_type TEXT;
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
BEGIN
  IF SESSION_USER::NAME <> 'modula_api'::NAME THEN
    RAISE EXCEPTION 'product request requires the authenticated API' USING ERRCODE = '42501';
  END IF;
  IF clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000 THEN
    RAISE EXCEPTION 'a bounded request reason is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO STRICT product_row FROM public.greenfield_developer_products
    WHERE product_id = requested_product_id FOR UPDATE;
  IF NOT (product_row.owner_account_id = requested_actor_id OR EXISTS (
    SELECT 1 FROM public.greenfield_developer_organisation_memberships AS member
    WHERE member.organisation_id = product_row.owner_organisation_id
      AND member.account_id = requested_actor_id AND member.state = 'ACTIVE'
      AND member.role IN ('OWNER', 'ADMIN')
  )) THEN
    RAISE EXCEPTION 'product request requires its current owner' USING ERRCODE = '42501';
  END IF;
  IF requested_action = 'ACTIVATE' AND product_row.state IN ('DRAFT', 'SUSPENDED') AND requested_recipient_id IS NULL THEN
    event_type := 'product_activation_requested';
  ELSIF requested_action = 'SUSPEND' AND product_row.state = 'ACTIVE' AND requested_recipient_id IS NULL THEN
    event_type := 'product_suspension_requested';
  ELSIF requested_action = 'TRANSFER' AND product_row.state IN ('DRAFT', 'ACTIVE', 'SUSPENDED')
    AND product_row.owner_account_id IS NOT NULL AND requested_recipient_id IS NOT NULL
    AND requested_recipient_id <> requested_actor_id
    AND EXISTS (SELECT 1 FROM public.greenfield_developer_profiles AS profile
      WHERE profile.account_id = requested_recipient_id AND profile.status = 'ACTIVE') THEN
    event_type := 'product_transfer_requested';
  ELSE
    RAISE EXCEPTION 'product transition is not eligible' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.greenfield_product_governance_requests (
    request_id, product_id, action, requester_account_id, recipient_account_id,
    recipient_accepted_at, state, reason, created_at
  ) VALUES (request_id, requested_product_id, requested_action, requested_actor_id,
    requested_recipient_id, NULL, 'PENDING', clean_reason, observed_now);
  INSERT INTO public.greenfield_product_governance_events (
    event_id, request_id, product_id, event_type, actor_account_id,
    actor_database_role, reason, details, occurred_at
  ) VALUES ('pge_' || pg_catalog.gen_random_uuid()::TEXT, request_id,
    requested_product_id, event_type, requested_actor_id, SESSION_USER::NAME,
    clean_reason, pg_catalog.jsonb_build_object('recipientAccountId', requested_recipient_id), observed_now);
  RETURN request_id;
END;
$$;

CREATE FUNCTION public.greenfield_product_transfer_accept(
  requested_request_id TEXT, requested_actor_id TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  request_row public.greenfield_product_governance_requests%ROWTYPE;
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  IF SESSION_USER::NAME <> 'modula_api'::NAME THEN
    RAISE EXCEPTION 'transfer acceptance requires the authenticated API' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO STRICT request_row FROM public.greenfield_product_governance_requests
    WHERE request_id = requested_request_id FOR UPDATE;
  IF request_row.action <> 'TRANSFER' OR request_row.state <> 'PENDING'
     OR request_row.recipient_account_id <> requested_actor_id
     OR request_row.recipient_accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'transfer acceptance is not eligible' USING ERRCODE = '42501';
  END IF;
  UPDATE public.greenfield_product_governance_requests
    SET recipient_accepted_at = observed_now WHERE request_id = requested_request_id;
  INSERT INTO public.greenfield_product_governance_events (
    event_id, request_id, product_id, event_type, actor_account_id,
    actor_database_role, reason, details, occurred_at
  ) VALUES ('pge_' || pg_catalog.gen_random_uuid()::TEXT, request_row.request_id,
    request_row.product_id, 'product_transfer_accepted', requested_actor_id,
    SESSION_USER::NAME, request_row.reason, '{}'::JSONB, observed_now);
  RETURN requested_request_id;
END;
$$;

CREATE FUNCTION public.greenfield_product_governance_decide(
  requested_actor_id TEXT, requested_request_id TEXT, approve BOOLEAN, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY');
  request_row public.greenfield_product_governance_requests%ROWTYPE;
  product_row public.greenfield_developer_products%ROWTYPE;
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
  event_type TEXT;
BEGIN
  IF requested_actor_id IS DISTINCT FROM actor_id
     OR approve IS NULL
     OR clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000 THEN
    RAISE EXCEPTION 'a bounded decision reason is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO STRICT request_row FROM public.greenfield_product_governance_requests
    WHERE request_id = requested_request_id FOR UPDATE;
  SELECT * INTO STRICT product_row FROM public.greenfield_developer_products
    WHERE product_id = request_row.product_id FOR UPDATE;
  IF request_row.state <> 'PENDING' OR actor_id IN (request_row.requester_account_id, request_row.recipient_account_id) THEN
    RAISE EXCEPTION 'product decision requires an independent operator' USING ERRCODE = '42501';
  END IF;
  IF NOT approve THEN
    event_type := 'product_request_rejected';
  ELSIF request_row.action = 'ACTIVATE' AND product_row.state IN ('DRAFT', 'SUSPENDED') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.greenfield_developer_source_connections AS source
      JOIN public.greenfield_publisher_namespaces AS namespace
        ON namespace.namespace = pg_catalog.split_part(product_row.product_id, '.', 1) || '.' || pg_catalog.split_part(product_row.product_id, '.', 2)
      WHERE source.product_id = product_row.product_id AND source.provider = 'github'
        AND source.state = 'ACTIVE' AND source.signing_verified_at IS NOT NULL
        AND namespace.publisher_id = product_row.publisher_id AND namespace.verified_at IS NOT NULL
        AND namespace.revoked_at IS NULL
        AND (NOT public.greenfield_signing_reserved_module(product_row.product_id)
          OR EXISTS (SELECT 1 FROM public.greenfield_publishers AS publisher
            WHERE publisher.publisher_id = product_row.publisher_id AND publisher.trust_level = 'firstParty'))
    ) THEN
      RAISE EXCEPTION 'product requires a verified source and namespace' USING ERRCODE = '42501';
    END IF;
    UPDATE public.greenfield_developer_products SET state = 'ACTIVE',
      signing_epoch = signing_epoch + 1, updated_at = observed_now
      WHERE product_id = product_row.product_id;
    event_type := 'product_activated';
  ELSIF request_row.action = 'SUSPEND' AND product_row.state = 'ACTIVE' THEN
    UPDATE public.greenfield_developer_products SET state = 'SUSPENDED',
      signing_epoch = signing_epoch + 1, updated_at = observed_now
      WHERE product_id = product_row.product_id;
    event_type := 'product_suspended';
  ELSIF request_row.action = 'TRANSFER' AND request_row.recipient_accepted_at IS NOT NULL
      AND product_row.owner_account_id = request_row.requester_account_id
      AND EXISTS (SELECT 1 FROM public.greenfield_publisher_owners AS owner
        WHERE owner.publisher_id = product_row.publisher_id AND owner.account_id = request_row.recipient_account_id) THEN
    UPDATE public.greenfield_developer_products SET state = 'SUSPENDED',
      owner_account_id = request_row.recipient_account_id,
      signing_epoch = signing_epoch + 1, updated_at = observed_now
      WHERE product_id = product_row.product_id;
    UPDATE public.greenfield_developer_source_connections
      SET signing_verified_at = NULL, signing_verified_by_account_id = NULL,
          signing_verification_evidence = NULL, signing_challenge = pg_catalog.gen_random_uuid()::TEXT,
          state = 'PENDING', updated_at = observed_now
      WHERE product_id = product_row.product_id;
    event_type := 'product_transferred';
  ELSE
    RAISE EXCEPTION 'product transition prerequisites changed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.greenfield_product_governance_requests
    SET state = CASE WHEN approve THEN 'APPROVED' ELSE 'REJECTED' END,
        operator_account_id = actor_id, operator_database_role = SESSION_USER::NAME,
        decided_at = observed_now WHERE request_id = request_row.request_id;
  IF approve THEN
    UPDATE public.greenfield_publisher_release_jobs
      SET state = 'conflicted', updated_at = observed_now, revision = revision + 1,
          error = pg_catalog.jsonb_build_object('code', 'PRODUCT_GOVERNANCE_CHANGED', 'message', 'Product signing authority changed; create a fresh release job')
      WHERE module_id = product_row.product_id
        AND state IN ('awaiting_approval', 'ready_for_signing', 'signing', 'signature_pending_verification', 'signature_verified', 'ready_for_review', 'publishing');
  END IF;
  INSERT INTO public.greenfield_product_governance_events (
    event_id, request_id, product_id, event_type, actor_account_id,
    actor_database_role, reason, details, occurred_at
  ) VALUES ('pge_' || pg_catalog.gen_random_uuid()::TEXT, request_row.request_id,
    request_row.product_id, event_type, actor_id, SESSION_USER::NAME,
    clean_reason, pg_catalog.jsonb_build_object('signingEpoch', product_row.signing_epoch + CASE WHEN approve THEN 1 ELSE 0 END), observed_now);
  RETURN event_type;
END;
$$;

CREATE FUNCTION public.greenfield_source_authority_verify(
  requested_actor_id TEXT, requested_source_id TEXT, requested_evidence JSONB, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('PUBLISHER_TRUST_AUTHORITY');
  source_row public.greenfield_developer_source_connections%ROWTYPE;
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
BEGIN
  SELECT * INTO STRICT source_row FROM public.greenfield_developer_source_connections
    WHERE source_connection_id = requested_source_id FOR UPDATE;
  IF requested_actor_id IS DISTINCT FROM actor_id
     OR source_row.provider <> 'github' OR source_row.state NOT IN ('PENDING', 'ACTIVE')
     OR actor_id = source_row.created_by_account_id
     OR requested_evidence IS NULL OR pg_catalog.jsonb_typeof(requested_evidence) <> 'object'
     OR requested_evidence ->> 'sourceConnectionId' IS DISTINCT FROM source_row.source_connection_id
     OR requested_evidence ->> 'productId' IS DISTINCT FROM source_row.product_id
     OR requested_evidence ->> 'sourceBranch' IS DISTINCT FROM source_row.default_branch
     OR requested_evidence ->> 'challenge' IS DISTINCT FROM source_row.signing_challenge
     OR requested_evidence ->> 'repository' IS DISTINCT FROM source_row.repository
     OR requested_evidence ->> 'repositoryId' IS NULL
     OR (source_row.repository_id IS NOT NULL
       AND source_row.repository_id IS DISTINCT FROM requested_evidence ->> 'repositoryId')
     OR requested_evidence ->> 'commit' IS NULL
     OR requested_evidence ->> 'commit' !~ '^[0-9a-f]{40}$'
     OR requested_evidence ->> 'proofPath' IS DISTINCT FROM '.well-known/modula-signing-source.json'
     OR clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000 THEN
    RAISE EXCEPTION 'GitHub control evidence is incomplete' USING ERRCODE = '42501';
  END IF;
  UPDATE public.greenfield_developer_source_connections
    SET state = 'ACTIVE', repository_id = requested_evidence ->> 'repositoryId',
        signing_verified_at = observed_now, signing_verified_by_account_id = actor_id,
        signing_verification_evidence = requested_evidence, updated_at = observed_now
    WHERE source_connection_id = requested_source_id;
  INSERT INTO public.greenfield_product_governance_events (
    event_id, request_id, product_id, event_type, actor_account_id,
    actor_database_role, reason, details, occurred_at
  ) VALUES ('pge_' || pg_catalog.gen_random_uuid()::TEXT, NULL, source_row.product_id,
    'source_signing_verified', actor_id, SESSION_USER::NAME, clean_reason,
    requested_evidence - 'challenge', observed_now);
  RETURN requested_source_id;
END;
$$;

CREATE TABLE public.greenfield_publisher_signing_grants (
  grant_id TEXT PRIMARY KEY CHECK (grant_id ~ '^psg_[0-9a-f-]{36}$'),
  publisher_id TEXT NOT NULL REFERENCES public.greenfield_publishers(publisher_id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED')),
  grant_kind TEXT NOT NULL CHECK (grant_kind IN ('STANDARD', 'PROBATIONARY')),
  first_party_authorized BOOLEAN NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  closed_reason TEXT,
  suspended_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  granted_by_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id),
  granted_by_database_role NAME NOT NULL,
  reason TEXT NOT NULL CHECK (pg_catalog.length(reason) BETWEEN 8 AND 1000 AND pg_catalog.strpos(pg_catalog.upper(reason), 'PRIVATE KEY') = 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (valid_until > valid_from AND valid_until <= valid_from + INTERVAL '397 days'),
  CHECK ((state = 'SUSPENDED') = (suspended_at IS NOT NULL)),
  CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL)),
  CHECK (state <> 'REVOKED' OR closed_at IS NOT NULL),
  CHECK (state <> 'EXPIRED' OR (closed_at IS NOT NULL AND closed_reason = 'EXPIRED')),
  CHECK (grant_kind <> 'PROBATIONARY' OR NOT first_party_authorized),
  CHECK (granted_by_account_id <> account_id)
);
CREATE UNIQUE INDEX greenfield_publisher_signing_grants_current_idx
  ON public.greenfield_publisher_signing_grants (publisher_id, account_id)
  WHERE closed_at IS NULL;
CREATE INDEX greenfield_publisher_signing_grants_history_idx
  ON public.greenfield_publisher_signing_grants (publisher_id, account_id, created_at DESC);

-- The API may edit ordinary profile text, but cannot lift a suspended profile
-- back into signing eligibility by changing its status directly.
CREATE FUNCTION public.greenfield_signing_profile_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'developer profile identity cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'CLOSED' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'closed developer profiles cannot be reactivated' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'CLOSED' AND OLD.status <> 'CLOSED'
     AND SESSION_USER::NAME = 'modula_api'::NAME
     AND public.greenfield_signing_account_closure_pending(OLD.account_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY') THEN
    RAISE EXCEPTION 'developer profile status requires independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_signing_profile_guard
  BEFORE UPDATE ON public.greenfield_developer_profiles
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_signing_profile_guard();
-- Deleting and reinserting an ACTIVE profile would otherwise erase CLOSED
-- and bypass the terminal status guard while a publisher grant still exists.
REVOKE DELETE ON public.greenfield_developer_profiles FROM modula_api, modula_worker;

-- Once a builder has a live publisher grant, a shared API login cannot add
-- that builder to another product-owning organisation under that publisher.
-- Existing invitations remain possible; activating them requires governance.
CREATE FUNCTION public.greenfield_signing_organisation_member_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE activating BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    activating := NEW.state = 'ACTIVE';
  ELSE
    activating := NEW.state = 'ACTIVE'
      AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.role IS DISTINCT FROM OLD.role);
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.membership_id IS DISTINCT FROM OLD.membership_id
    OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id
    OR NEW.account_id IS DISTINCT FROM OLD.account_id
  ) THEN
    RAISE EXCEPTION 'organisation membership identity cannot be repointed' USING ERRCODE = '42501';
  END IF;
  IF activating
     AND NOT public.greenfield_publisher_authority_has('PUBLISHER_TRUST_AUTHORITY')
     AND EXISTS (
       SELECT 1 FROM public.greenfield_publisher_signing_grants AS signing_grant
       WHERE signing_grant.account_id = NEW.account_id
         AND signing_grant.state = 'ACTIVE' AND signing_grant.closed_at IS NULL
         AND signing_grant.valid_from <= pg_catalog.clock_timestamp()
         AND signing_grant.valid_until > pg_catalog.clock_timestamp()
         AND (
           EXISTS (SELECT 1 FROM public.greenfield_publisher_owners AS owner
             WHERE owner.publisher_id = signing_grant.publisher_id
               AND owner.organisation_id = NEW.organisation_id)
           OR EXISTS (SELECT 1 FROM public.greenfield_developer_products AS product
             WHERE product.publisher_id = signing_grant.publisher_id
               AND product.owner_organisation_id = NEW.organisation_id
               AND product.state = 'ACTIVE')
         )
     ) THEN
    RAISE EXCEPTION 'organisation signing access requires independent governance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_signing_organisation_member_guard
  BEFORE INSERT OR UPDATE ON public.greenfield_developer_organisation_memberships
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_signing_organisation_member_guard();

ALTER TABLE public.greenfield_publisher_release_jobs
  ADD CONSTRAINT greenfield_release_signing_grant_fk
    FOREIGN KEY (signing_grant_id) REFERENCES public.greenfield_publisher_signing_grants(grant_id),
  ADD CONSTRAINT greenfield_release_signing_grant_binding_check
    CHECK ((signing_grant_id IS NULL) = (signing_product_epoch IS NULL));

CREATE FUNCTION public.greenfield_signing_job_authorized(requested_job_id TEXT)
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
      AND job.approved_by_account_id <> signing_grant.granted_by_account_id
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

CREATE FUNCTION public.greenfield_signing_job_binding_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.signing_request_id IS NOT NULL AND NEW.signing_request_id IS NOT NULL
     AND (NEW.signing_grant_id IS DISTINCT FROM OLD.signing_grant_id
       OR NEW.signing_product_epoch IS DISTINCT FROM OLD.signing_product_epoch) THEN
    RAISE EXCEPTION 'a signing request cannot change its grant episode or product epoch' USING ERRCODE = '42501';
  END IF;
  IF NEW.signing_request_id IS NOT NULL AND NEW.signing_receipt IS NOT NULL THEN
    NEW.signing_receipt := NEW.signing_receipt || pg_catalog.jsonb_build_object(
      'grantId', NEW.signing_grant_id, 'productEpoch', NEW.signing_product_epoch
    );
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_signing_job_binding_guard
  BEFORE INSERT OR UPDATE ON public.greenfield_publisher_release_jobs
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_signing_job_binding_guard();

CREATE FUNCTION public.greenfield_signing_job_transition_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.signing_request_id IS NOT NULL
     AND NEW.state IN ('signing', 'signature_pending_verification', 'signature_verified',
       'ready_for_review', 'publishing', 'published')
     AND (TG_OP = 'INSERT' OR NEW.state IS DISTINCT FROM OLD.state
       OR NEW.signing_request_id IS DISTINCT FROM OLD.signing_request_id
       OR NEW.signing_grant_id IS DISTINCT FROM OLD.signing_grant_id
       OR NEW.signing_product_epoch IS DISTINCT FROM OLD.signing_product_epoch)
     AND NOT public.greenfield_signing_job_authorized(NEW.job_id) THEN
    RAISE EXCEPTION 'online release lost its bound signing authorization' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_signing_job_transition_guard
  AFTER INSERT OR UPDATE ON public.greenfield_publisher_release_jobs
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_signing_job_transition_guard();

-- Serialize publication against grant suspension/revocation. The publication
-- authority holds this row lock through its release and job transitions;
-- an already committed revocation therefore wins before any catalogue write.
CREATE FUNCTION public.greenfield_builder_publish_paid(requested_account_id TEXT)
RETURNS BOOLEAN LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.greenfield_entitlements AS entitlement
    JOIN public.greenfield_offers AS offer ON offer.offer_id = entitlement.offer_id
    JOIN public.greenfield_entitlement_capabilities AS capability
      ON capability.entitlement_id = entitlement.entitlement_id
    JOIN public.greenfield_external_billing_receipts AS receipt
      ON receipt.receipt_id = entitlement.external_receipt_id
    JOIN public.greenfield_billing_adapter_registrations AS adapter
      ON adapter.adapter = receipt.adapter
    WHERE entitlement.owner_type = 'ACCOUNT'
      AND entitlement.owner_account_id = requested_account_id
      AND entitlement.product_id = 'modula.builder-programme'
      AND entitlement.offer_id = 'modula.builder.publish.annual'
      AND entitlement.state = 'ACTIVE'
      AND entitlement.source IN ('APPLE', 'GOOGLE', 'WEB')
      AND entitlement.started_at <= pg_catalog.clock_timestamp()
      AND entitlement.expires_at > pg_catalog.clock_timestamp()
      AND entitlement.expires_at <= entitlement.started_at + INTERVAL '365 days'
      AND offer.product_id = entitlement.product_id AND offer.state = 'ACTIVE'
      AND offer.kind = 'SUBSCRIPTION'
      AND offer.commercial_terms ->> 'currency' = 'EUR'
      AND offer.commercial_terms ->> 'priceMinor' = '1000'
      AND capability.capability = 'builder.publish'
      AND receipt.state = 'VERIFIED'
      AND receipt.owner_account_id = requested_account_id
      AND receipt.product_id = entitlement.product_id
      AND receipt.offer_id = entitlement.offer_id
      AND receipt.verified_by_service_id IS NOT NULL
      AND adapter.state = 'ACTIVE'
  );
$$;
CREATE FUNCTION public.greenfield_online_publication_grant_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  bound_job RECORD;
  bound_grant public.greenfield_publisher_signing_grants%ROWTYPE;
  publisher_trust TEXT;
BEGIN
  IF NEW.release_state <> 'published' OR OLD.release_state = 'published' THEN
    RETURN NEW;
  END IF;
  -- A job may have cleared its current request during a later validation
  -- attempt. Its append-only signing history still makes this an online
  -- candidate, so a separate registry publisher must not bypass revocation.
  IF NOT EXISTS (
    SELECT 1 FROM public.greenfield_publisher_release_jobs AS attempted_job
    WHERE attempted_job.release_id = NEW.release_id
      AND (attempted_job.signing_request_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM public.greenfield_publisher_signing_audit_events AS event
        WHERE event.job_id = attempted_job.job_id
          AND event.event_type IN ('signing_requested', 'signing_started', 'signature_created')
      ))
  ) THEN RETURN NEW; END IF;
  SELECT job.job_id, job.signing_grant_id, job.publisher_id, job.sign_requested_by_account_id
    INTO bound_job
    FROM public.greenfield_publisher_release_jobs AS job
    WHERE job.release_id = NEW.release_id AND job.state = 'publishing'
      AND job.signing_request_id IS NOT NULL
    ORDER BY job.created_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an online signing attempt requires its authorized publication job'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO STRICT bound_grant
    FROM public.greenfield_publisher_signing_grants
    WHERE grant_id = bound_job.signing_grant_id FOR SHARE;
  IF NOT public.greenfield_signing_job_authorized(bound_job.job_id) THEN
    RAISE EXCEPTION 'online release lost its signing authorization before publication' USING ERRCODE = '42501';
  END IF;
  SELECT trust_level INTO publisher_trust FROM public.greenfield_publishers
    WHERE publisher_id = bound_job.publisher_id;
  IF bound_grant.grant_kind = 'PROBATIONARY' THEN
    RAISE EXCEPTION 'probationary Builder grants allow preview but not publication' USING ERRCODE = '42501';
  END IF;
  IF publisher_trust IS DISTINCT FROM 'firstParty'
     AND NOT public.greenfield_builder_publish_paid(bound_job.sign_requested_by_account_id) THEN
    RAISE EXCEPTION 'third-party publication requires verified annual payment authority' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_online_publication_grant_guard
  BEFORE UPDATE OF release_state ON public.greenfield_module_releases
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_online_publication_grant_guard();

CREATE TABLE public.greenfield_publisher_signing_grant_events (
  event_id TEXT PRIMARY KEY CHECK (event_id ~ '^psge_[0-9a-f-]{36}$'),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'signing_authorization_granted', 'signing_authorization_renewed',
    'signing_authorization_closed', 'signing_authorization_suspended',
    'signing_authorization_resumed', 'signing_authorization_revoked',
    'signing_authorization_expired'
  )),
  grant_id TEXT NOT NULL REFERENCES public.greenfield_publisher_signing_grants(grant_id) ON DELETE RESTRICT,
  prior_grant_id TEXT REFERENCES public.greenfield_publisher_signing_grants(grant_id) ON DELETE RESTRICT,
  publisher_id TEXT NOT NULL REFERENCES public.greenfield_publishers(publisher_id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id) ON DELETE RESTRICT,
  actor_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id) ON DELETE RESTRICT,
  actor_database_role NAME NOT NULL,
  database_transaction_id XID8 NOT NULL,
  reason TEXT NOT NULL CHECK (pg_catalog.length(reason) BETWEEN 8 AND 1000 AND pg_catalog.strpos(pg_catalog.upper(reason), 'PRIVATE KEY') = 0),
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  CHECK (actor_account_id <> account_id)
);
CREATE INDEX greenfield_publisher_signing_grant_events_subject_idx
  ON public.greenfield_publisher_signing_grant_events (publisher_id, account_id, occurred_at DESC);

CREATE FUNCTION public.greenfield_signing_grant_event_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'signing grant history is append-only' USING ERRCODE = '42501';
  END IF;
  IF NOT public.greenfield_publisher_authority_has('SIGNING_AUTHORIZATION_AUTHORITY')
     OR NEW.actor_account_id IS DISTINCT FROM public.greenfield_publisher_authority_actor('SIGNING_AUTHORIZATION_AUTHORITY')
     OR NEW.actor_database_role IS DISTINCT FROM SESSION_USER::NAME
     OR NEW.database_transaction_id IS DISTINCT FROM pg_catalog.pg_current_xact_id()
     OR NOT EXISTS (
       SELECT 1 FROM public.greenfield_publisher_signing_grants AS grant_row
       WHERE grant_row.grant_id = NEW.grant_id
         AND grant_row.publisher_id = NEW.publisher_id
         AND grant_row.account_id = NEW.account_id
         AND grant_row.valid_from = NEW.valid_from
         AND grant_row.valid_until = NEW.valid_until
     ) THEN
    RAISE EXCEPTION 'signing grant event has no matching authority transition' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_signing_grant_event_authenticity
  BEFORE INSERT ON public.greenfield_publisher_signing_grant_events
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_signing_grant_event_guard();
CREATE TRIGGER greenfield_signing_grant_event_append_only
  BEFORE UPDATE OR DELETE ON public.greenfield_publisher_signing_grant_events
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_signing_grant_event_guard();

CREATE FUNCTION public.greenfield_signing_grant_eligible(
  requested_publisher_id TEXT, requested_account_id TEXT, requested_first_party BOOLEAN
) RETURNS BOOLEAN LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.greenfield_developer_profiles AS profile
    JOIN public.greenfield_developer_programme_memberships AS membership
      ON membership.account_id = profile.account_id AND membership.organisation_id IS NULL
    JOIN public.greenfield_publishers AS publisher
      ON publisher.publisher_id = requested_publisher_id
    WHERE profile.account_id = requested_account_id
      AND profile.status = 'ACTIVE'
      AND membership.state = 'ACTIVE'
      AND publisher.status = 'verified'
      AND publisher.revoked_at IS NULL
      AND (
        (requested_first_party AND publisher.trust_level = 'firstParty')
        OR (NOT requested_first_party AND publisher.trust_level IN ('verifiedPublisher', 'reviewedCommunity'))
      )
      AND EXISTS (
        SELECT 1 FROM public.greenfield_publisher_owners AS owner
        WHERE owner.publisher_id = requested_publisher_id
          AND (owner.account_id = requested_account_id OR EXISTS (
            SELECT 1 FROM public.greenfield_developer_organisation_memberships AS member
            WHERE member.organisation_id = owner.organisation_id
              AND member.account_id = requested_account_id
              AND member.state = 'ACTIVE'
              AND member.role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER')
          ))
      )
      AND EXISTS (
        SELECT 1
        FROM public.greenfield_developer_products AS product
        JOIN public.greenfield_developer_source_connections AS source
          ON source.product_id = product.product_id
        JOIN public.greenfield_publisher_namespaces AS namespace
          ON namespace.namespace = pg_catalog.split_part(product.product_id, '.', 1) || '.' || pg_catalog.split_part(product.product_id, '.', 2)
        WHERE product.publisher_id = requested_publisher_id
          AND product.state = 'ACTIVE'
          AND namespace.publisher_id = requested_publisher_id
          AND namespace.verified_at IS NOT NULL
          AND namespace.revoked_at IS NULL
          AND source.provider = 'github'
          AND source.state = 'ACTIVE'
          AND source.signing_verified_at IS NOT NULL
          AND (product.owner_account_id = requested_account_id OR EXISTS (
            SELECT 1 FROM public.greenfield_developer_organisation_memberships AS product_member
            WHERE product_member.organisation_id = product.owner_organisation_id
              AND product_member.account_id = requested_account_id
              AND product_member.state = 'ACTIVE'
              AND product_member.role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER')
          ))
          AND (NOT requested_first_party OR namespace.namespace = 'digital.modula')
          AND (requested_first_party OR NOT public.greenfield_signing_reserved_module(product.product_id))
      )
  );
$$;

CREATE FUNCTION public.greenfield_signing_grant_authority_isolated()
RETURNS BOOLEAN LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = membership.member
    WHERE grantor_role.rolname = SESSION_USER::NAME
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.greenfield_publisher_release_authority_principals AS principal
    JOIN pg_catalog.pg_roles AS authority_role
      ON authority_role.rolname = principal.database_role
    WHERE principal.active AND principal.revoked_at IS NULL
      AND principal.database_role <> SESSION_USER::NAME
      AND pg_catalog.pg_has_role(SESSION_USER::NAME, authority_role.rolname, 'member')
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.greenfield_publisher_release_authority_principals AS principal
    WHERE principal.database_role = SESSION_USER::NAME
      AND principal.active AND principal.revoked_at IS NULL
      AND principal.authority <> 'SIGNING_AUTHORIZATION_AUTHORITY'
  )
  AND NOT pg_catalog.pg_has_role(SESSION_USER::NAME, 'modula_api', 'member')
  AND NOT pg_catalog.pg_has_role(SESSION_USER::NAME, 'modula_worker', 'member')
  AND NOT pg_catalog.pg_has_role(SESSION_USER::NAME, 'modula_migrator', 'member')
  AND NOT pg_catalog.has_function_privilege(SESSION_USER::NAME, 'public.greenfield_signing_runner_claim(text,integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege(SESSION_USER::NAME, 'public.greenfield_release_approver_record(text,text,text,text,text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege(SESSION_USER::NAME, 'public.greenfield_publication_authority_publish_next()', 'EXECUTE')
  AND NOT pg_catalog.has_table_privilege(SESSION_USER::NAME, 'public.greenfield_publisher_signing_grants', 'INSERT,UPDATE,DELETE');
$$;

CREATE FUNCTION public.greenfield_signing_grant_issue(
  requested_actor_id TEXT, requested_publisher_id TEXT, requested_account_id TEXT,
  requested_first_party BOOLEAN, requested_probationary BOOLEAN, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('SIGNING_AUTHORIZATION_AUTHORITY');
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  current_grant public.greenfield_publisher_signing_grants%ROWTYPE;
  issued_id TEXT := 'psg_' || pg_catalog.gen_random_uuid()::TEXT;
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
  event_type TEXT := 'signing_authorization_granted';
  duration INTERVAL := CASE WHEN requested_probationary THEN INTERVAL '30 days' ELSE INTERVAL '365 days' END;
BEGIN
  IF NOT public.greenfield_signing_grant_authority_isolated() THEN
    RAISE EXCEPTION 'grantor database principal has inherited another authority' USING ERRCODE = '42501';
  END IF;
  IF requested_actor_id IS DISTINCT FROM actor_id THEN
    RAISE EXCEPTION 'grantor credential does not match the authenticated operator' USING ERRCODE = '42501';
  END IF;
  IF requested_account_id = actor_id THEN
    RAISE EXCEPTION 'an operator cannot issue a signing grant to themself' USING ERRCODE = '42501';
  END IF;
  IF clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000
     OR pg_catalog.strpos(pg_catalog.upper(clean_reason), 'PRIVATE KEY') > 0 THEN
    RAISE EXCEPTION 'a bounded public reason is required' USING ERRCODE = '22023';
  END IF;
  IF requested_first_party IS NULL OR requested_probationary IS NULL
     OR (requested_first_party AND requested_probationary)
     OR NOT public.greenfield_signing_grant_eligible(requested_publisher_id, requested_account_id, requested_first_party) THEN
    RAISE EXCEPTION 'publisher signing grant prerequisites are incomplete' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(requested_publisher_id || ':' || requested_account_id, 0));
  IF NOT requested_first_party AND NOT requested_probationary AND NOT EXISTS (
    SELECT 1 FROM public.greenfield_publisher_signing_grants AS first_grant
    WHERE first_grant.publisher_id = requested_publisher_id
      AND first_grant.account_id = requested_account_id
      AND first_grant.grant_kind = 'PROBATIONARY'
      AND first_grant.state IN ('ACTIVE', 'EXPIRED')
      AND (first_grant.closed_reason IS NULL OR first_grant.closed_reason = 'EXPIRED')
      AND first_grant.valid_from <= observed_now - INTERVAL '30 days'
      AND first_grant.valid_until <= observed_now
      AND NOT EXISTS (
        SELECT 1 FROM public.greenfield_publisher_signing_grant_events AS interruption
        WHERE interruption.grant_id = first_grant.grant_id
          AND interruption.event_type IN ('signing_authorization_suspended',
            'signing_authorization_revoked')
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.greenfield_programme_governance_events AS interruption
        WHERE interruption.account_id = requested_account_id
          AND interruption.occurred_at >= first_grant.valid_from
          AND interruption.state <> 'ACTIVE'
      )
  ) THEN
    RAISE EXCEPTION 'a third-party builder must complete the first 30-day probation before a standard grant'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO current_grant
    FROM public.greenfield_publisher_signing_grants AS grant_row
    WHERE grant_row.publisher_id = requested_publisher_id
      AND grant_row.account_id = requested_account_id
      AND grant_row.closed_at IS NULL
    FOR UPDATE;
  IF requested_probationary AND EXISTS (
    SELECT 1 FROM public.greenfield_publisher_signing_grants AS old
    WHERE old.publisher_id = requested_publisher_id AND old.account_id = requested_account_id
  ) THEN
    RAISE EXCEPTION 'probationary signing is available only for the first grant' USING ERRCODE = '42501';
  END IF;
  IF current_grant.grant_id IS NOT NULL THEN
    IF current_grant.valid_until <= observed_now THEN
      UPDATE public.greenfield_publisher_signing_grants
        SET state = 'EXPIRED', closed_at = observed_now, closed_reason = 'EXPIRED',
            suspended_at = NULL, updated_at = observed_now
        WHERE grant_id = current_grant.grant_id;
      INSERT INTO public.greenfield_publisher_signing_grant_events (
        event_id, event_type, grant_id, prior_grant_id, publisher_id, account_id,
        actor_account_id, actor_database_role, database_transaction_id, reason,
        valid_from, valid_until, occurred_at
      ) VALUES (
        'psge_' || pg_catalog.gen_random_uuid()::TEXT, 'signing_authorization_expired',
        current_grant.grant_id, NULL, requested_publisher_id, requested_account_id,
        actor_id, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), clean_reason,
        current_grant.valid_from, current_grant.valid_until, observed_now
      );
      event_type := 'signing_authorization_renewed';
    ELSIF current_grant.state = 'SUSPENDED' THEN
      RAISE EXCEPTION 'a suspended grant must be resumed or revoked' USING ERRCODE = '42501';
    ELSIF current_grant.valid_until > observed_now + INTERVAL '30 days' THEN
      RAISE EXCEPTION 'the current grant is not due for renewal' USING ERRCODE = '23505';
    ELSE
      UPDATE public.greenfield_publisher_signing_grants
        SET closed_at = observed_now, closed_reason = 'RENEWED', updated_at = observed_now
        WHERE grant_id = current_grant.grant_id;
      INSERT INTO public.greenfield_publisher_signing_grant_events (
        event_id, event_type, grant_id, prior_grant_id, publisher_id, account_id,
        actor_account_id, actor_database_role, database_transaction_id, reason,
        valid_from, valid_until, occurred_at
      ) VALUES (
        'psge_' || pg_catalog.gen_random_uuid()::TEXT, 'signing_authorization_closed',
        current_grant.grant_id, NULL, requested_publisher_id, requested_account_id,
        actor_id, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), clean_reason,
        current_grant.valid_from, current_grant.valid_until, observed_now
      );
      event_type := 'signing_authorization_renewed';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM public.greenfield_publisher_signing_grants AS old
    WHERE old.publisher_id = requested_publisher_id AND old.account_id = requested_account_id
  ) THEN
    event_type := 'signing_authorization_renewed';
  END IF;
  INSERT INTO public.greenfield_publisher_signing_grants (
    grant_id, publisher_id, account_id, state, grant_kind, first_party_authorized,
    valid_from, valid_until, closed_at, closed_reason, suspended_at, revoked_at,
    granted_by_account_id, granted_by_database_role, reason, created_at, updated_at
  ) VALUES (
    issued_id, requested_publisher_id, requested_account_id, 'ACTIVE',
    CASE WHEN requested_probationary THEN 'PROBATIONARY' ELSE 'STANDARD' END,
    requested_first_party, observed_now, observed_now + duration, NULL, NULL, NULL, NULL,
    actor_id, SESSION_USER::NAME, clean_reason, observed_now, observed_now
  );
  INSERT INTO public.greenfield_publisher_signing_grant_events (
    event_id, event_type, grant_id, prior_grant_id, publisher_id, account_id,
    actor_account_id, actor_database_role, database_transaction_id, reason,
    valid_from, valid_until, occurred_at
  ) VALUES (
    'psge_' || pg_catalog.gen_random_uuid()::TEXT, event_type, issued_id,
    current_grant.grant_id, requested_publisher_id, requested_account_id,
    actor_id, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), clean_reason,
    observed_now, observed_now + duration, observed_now
  );
  RETURN issued_id;
END;
$$;

CREATE FUNCTION public.greenfield_signing_grant_change(
  requested_actor_id TEXT, requested_grant_id TEXT, requested_action TEXT, requested_reason TEXT
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('SIGNING_AUTHORIZATION_AUTHORITY');
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  grant_row public.greenfield_publisher_signing_grants%ROWTYPE;
  event_type TEXT;
  clean_reason TEXT := pg_catalog.btrim(requested_reason);
BEGIN
  IF NOT public.greenfield_signing_grant_authority_isolated() THEN
    RAISE EXCEPTION 'grantor database principal has inherited another authority' USING ERRCODE = '42501';
  END IF;
  IF requested_actor_id IS DISTINCT FROM actor_id THEN
    RAISE EXCEPTION 'grantor credential does not match the authenticated operator' USING ERRCODE = '42501';
  END IF;
  IF clean_reason IS NULL OR pg_catalog.length(clean_reason) NOT BETWEEN 8 AND 1000
     OR pg_catalog.strpos(pg_catalog.upper(clean_reason), 'PRIVATE KEY') > 0 THEN
    RAISE EXCEPTION 'a bounded public reason is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO STRICT grant_row FROM public.greenfield_publisher_signing_grants
    WHERE grant_id = requested_grant_id FOR UPDATE;
  IF actor_id = grant_row.account_id THEN
    RAISE EXCEPTION 'an operator cannot change their own signing grant' USING ERRCODE = '42501';
  END IF;
  IF grant_row.closed_at IS NOT NULL OR grant_row.valid_until <= observed_now THEN
    RAISE EXCEPTION 'the signing grant is closed or expired' USING ERRCODE = '42501';
  END IF;
  IF requested_action = 'SUSPEND' AND grant_row.state = 'ACTIVE' THEN
    UPDATE public.greenfield_publisher_signing_grants
      SET state = 'SUSPENDED', suspended_at = observed_now, updated_at = observed_now
      WHERE grant_id = requested_grant_id;
    event_type := 'signing_authorization_suspended';
  ELSIF requested_action = 'RESUME' AND grant_row.state = 'SUSPENDED'
      AND public.greenfield_signing_grant_eligible(grant_row.publisher_id, grant_row.account_id, grant_row.first_party_authorized) THEN
    UPDATE public.greenfield_publisher_signing_grants
      SET state = 'ACTIVE', suspended_at = NULL, updated_at = observed_now
      WHERE grant_id = requested_grant_id;
    event_type := 'signing_authorization_resumed';
  ELSIF requested_action = 'REVOKE' AND grant_row.state IN ('ACTIVE', 'SUSPENDED') THEN
    UPDATE public.greenfield_publisher_signing_grants
      SET state = 'REVOKED', suspended_at = NULL, revoked_at = observed_now,
          closed_at = observed_now, closed_reason = 'REVOKED', updated_at = observed_now
      WHERE grant_id = requested_grant_id;
    event_type := 'signing_authorization_revoked';
  ELSE
    RAISE EXCEPTION 'invalid signing grant transition' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.greenfield_publisher_signing_grant_events (
    event_id, event_type, grant_id, prior_grant_id, publisher_id, account_id,
    actor_account_id, actor_database_role, database_transaction_id, reason,
    valid_from, valid_until, occurred_at
  ) VALUES (
    'psge_' || pg_catalog.gen_random_uuid()::TEXT, event_type, grant_row.grant_id, NULL,
    grant_row.publisher_id, grant_row.account_id, actor_id, SESSION_USER::NAME,
    pg_catalog.pg_current_xact_id(), clean_reason, grant_row.valid_from,
    grant_row.valid_until, observed_now
  );
  RETURN event_type;
EXCEPTION WHEN NO_DATA_FOUND THEN
  RAISE EXCEPTION 'signing grant not found' USING ERRCODE = 'P0002';
END;
$$;

CREATE FUNCTION public.greenfield_signing_grant_expire_due(
  requested_actor_id TEXT, requested_publisher_id TEXT
) RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor_id TEXT := public.greenfield_publisher_authority_actor('SIGNING_AUTHORIZATION_AUTHORITY');
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  grant_row public.greenfield_publisher_signing_grants%ROWTYPE;
  expired_count INTEGER := 0;
BEGIN
  IF NOT public.greenfield_signing_grant_authority_isolated()
     OR requested_actor_id IS DISTINCT FROM actor_id
     OR requested_publisher_id IS NULL THEN
    RAISE EXCEPTION 'grant expiry requires the authenticated grantor authority' USING ERRCODE = '42501';
  END IF;
  FOR grant_row IN
    SELECT * FROM public.greenfield_publisher_signing_grants
    WHERE publisher_id = requested_publisher_id
      AND closed_at IS NULL AND valid_until <= observed_now
    FOR UPDATE
  LOOP
    UPDATE public.greenfield_publisher_signing_grants
      SET state = 'EXPIRED', closed_at = observed_now, closed_reason = 'EXPIRED',
          suspended_at = NULL, updated_at = observed_now
      WHERE grant_id = grant_row.grant_id;
    INSERT INTO public.greenfield_publisher_signing_grant_events (
      event_id, event_type, grant_id, prior_grant_id, publisher_id, account_id,
      actor_account_id, actor_database_role, database_transaction_id, reason,
      valid_from, valid_until, occurred_at
    ) VALUES (
      'psge_' || pg_catalog.gen_random_uuid()::TEXT, 'signing_authorization_expired',
      grant_row.grant_id, NULL, grant_row.publisher_id, grant_row.account_id,
      actor_id, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(),
      'Authorization validity window ended', grant_row.valid_from, grant_row.valid_until, observed_now
    );
    expired_count := expired_count + 1;
  END LOOP;
  RETURN expired_count;
END;
$$;

REVOKE ALL ON TABLE public.greenfield_publisher_signing_grants,
  public.greenfield_publisher_signing_grant_events FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON TABLE public.greenfield_publisher_signing_grants,
  public.greenfield_publisher_signing_grant_events TO modula_api, modula_backup;
GRANT SELECT ON TABLE public.greenfield_publisher_signing_grants TO modula_worker;
REVOKE ALL ON FUNCTION public.greenfield_signing_grant_event_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_grant_eligible(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_grant_authority_isolated() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_grant_issue(TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_grant_change(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_grant_expire_due(TEXT, TEXT) FROM PUBLIC;

REVOKE ALL ON TABLE public.greenfield_product_governance_requests,
  public.greenfield_product_governance_events,
  public.greenfield_programme_governance_events,
  public.greenfield_publisher_governance_events FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON TABLE public.greenfield_product_governance_requests,
  public.greenfield_product_governance_events,
  public.greenfield_programme_governance_events,
  public.greenfield_publisher_governance_events TO modula_api, modula_backup;
GRANT SELECT ON TABLE public.greenfield_publisher_signing_grant_events TO modula_worker;

REVOKE ALL ON FUNCTION public.greenfield_product_governance_event_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_programme_event_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_publisher_governance_event_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_product_state_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_account_closure_pending(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_source_signing_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_programme_state_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_namespace_state_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_first_party_owner_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_reserved_module(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_product_governance_request(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_product_transfer_accept(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_product_governance_decide(TEXT, TEXT, BOOLEAN, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_source_authority_verify(TEXT, TEXT, JSONB, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_programme_authority_set(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_publisher_owner_authority_link(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_namespace_authority_verify(TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_job_authorized(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_job_binding_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.greenfield_signing_job_transition_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.greenfield_product_governance_request(TEXT, TEXT, TEXT, TEXT, TEXT),
  public.greenfield_product_transfer_accept(TEXT, TEXT),
  public.greenfield_signing_job_authorized(TEXT) TO modula_api;

CREATE OR REPLACE FUNCTION public.greenfield_signing_runner_claim(
  requested_worker_id TEXT,
  requested_lease_ms INTEGER DEFAULT 600000
)
RETURNS TABLE (
  queue_job_id TEXT,
  release_job_id TEXT,
  signing_request_id TEXT,
  publisher_id TEXT,
  module_id TEXT,
  version TEXT,
  release_id TEXT,
  approval_sha256 TEXT,
  approved_facts JSONB,
  identity_id TEXT,
  signing_key_id TEXT,
  provider TEXT,
  provider_key_ref TEXT,
  identity_purpose TEXT,
  identity_first_party_authorized BOOLEAN,
  identity_valid_from TIMESTAMPTZ,
  identity_valid_until TIMESTAMPTZ,
  public_key_pem TEXT,
  public_key_fingerprint TEXT,
  attempt_count INTEGER,
  maximum_attempts INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  current_xid XID8 := pg_catalog.pg_current_xact_id();
  observed_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  selected RECORD;
BEGIN
  IF NOT public.greenfield_publisher_authority_has('SIGNING_RUNNER') THEN
    RAISE EXCEPTION 'signing runner database authority is not active' USING ERRCODE = '42501';
  END IF;
  IF requested_worker_id IS NULL OR pg_catalog.length(requested_worker_id) NOT BETWEEN 3 AND 240 THEN
    RAISE EXCEPTION 'runner worker id must contain 3 to 240 characters' USING ERRCODE = '22023';
  END IF;
  IF requested_lease_ms NOT BETWEEN 1000 AND 900000 THEN
    RAISE EXCEPTION 'runner lease must be between 1000 and 900000 milliseconds' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.greenfield_publisher_release_signing_claims
    WHERE transaction_id = current_xid
  ) THEN
    RAISE EXCEPTION 'this transaction already owns a signing claim' USING ERRCODE = '25001';
  END IF;

  SELECT
    queue.id AS queue_job_id,
    release_job.job_id AS release_job_id,
    release_job.signing_request_id,
    release_job.signing_grant_id,
    release_job.publisher_id,
    release_job.module_id,
    release_job.version,
    release_job.release_id,
    release_job.approval_sha256,
    release_job.approved_facts,
    identity.identity_id,
    identity.signing_key_id,
    identity.provider,
    identity.provider_key_ref,
    identity.purpose AS identity_purpose,
    identity.first_party_authorized AS identity_first_party_authorized,
    identity.valid_from AS identity_valid_from,
    identity.valid_until AS identity_valid_until,
    signing_key.public_key_pem,
    signing_key.fingerprint AS public_key_fingerprint,
    queue.attempt_count + 1 AS attempt_count,
    queue.maximum_attempts
  INTO selected
  FROM public.background_jobs AS queue
  JOIN public.greenfield_publisher_release_jobs AS release_job
    ON release_job.job_id = queue.payload ->> 'releaseJobId'
  JOIN LATERAL (
    SELECT candidate.*
    FROM public.greenfield_publisher_online_signing_identities AS candidate
    WHERE candidate.publisher_id = release_job.publisher_id
      AND candidate.state = 'ACTIVE'
      AND candidate.valid_from <= observed_now
      AND candidate.valid_until > observed_now
      AND (
        (candidate.purpose = 'MODULA_FIRST_PARTY' AND candidate.first_party_authorized
          AND EXISTS (SELECT 1 FROM public.greenfield_publishers AS first_party_publisher
            WHERE first_party_publisher.publisher_id = release_job.publisher_id
              AND first_party_publisher.trust_level = 'firstParty'))
        OR (candidate.purpose = 'PUBLISHER'
          AND NOT EXISTS (SELECT 1 FROM public.greenfield_publishers AS first_party_publisher
            WHERE first_party_publisher.publisher_id = release_job.publisher_id
              AND first_party_publisher.trust_level = 'firstParty'))
      )
      AND EXISTS (
        SELECT 1 FROM public.greenfield_publisher_signing_keys AS active_key
        WHERE active_key.key_id = candidate.signing_key_id
          AND active_key.publisher_id = release_job.publisher_id
          AND active_key.state = 'ACTIVE' AND active_key.revoked_at IS NULL
          AND active_key.valid_from <= observed_now
          AND (active_key.valid_until IS NULL OR active_key.valid_until > observed_now)
      )
    ORDER BY candidate.identity_id
    LIMIT 1
  ) AS identity ON TRUE
  JOIN public.greenfield_publisher_signing_keys AS signing_key
    ON signing_key.key_id = identity.signing_key_id
   AND signing_key.publisher_id = release_job.publisher_id
   AND signing_key.state = 'ACTIVE'
   AND signing_key.revoked_at IS NULL
   AND signing_key.valid_from <= observed_now
   AND (signing_key.valid_until IS NULL OR signing_key.valid_until > observed_now)
  JOIN public.greenfield_publisher_signing_grants AS signing_grant
    ON signing_grant.grant_id = release_job.signing_grant_id
   AND signing_grant.publisher_id = release_job.publisher_id
   AND signing_grant.account_id = release_job.sign_requested_by_account_id
   AND signing_grant.state = 'ACTIVE'
   AND signing_grant.closed_at IS NULL
   AND signing_grant.valid_from <= observed_now
   AND signing_grant.valid_until > observed_now
  JOIN public.greenfield_publishers AS publisher
    ON publisher.publisher_id = release_job.publisher_id
   AND publisher.status = 'verified'
   AND publisher.revoked_at IS NULL
  WHERE queue.dispatch_mode = 'PUBLISHER_RELEASE_RUNNER'
    AND queue.service_id = 'service.publisher-release-runner'
    AND queue.job_type = 'publisher.release-job.sign'
    AND queue.payload = pg_catalog.jsonb_build_object('releaseJobId', release_job.job_id)
    AND queue.status IN ('QUEUED', 'RETRYING')
    AND queue.available_at <= observed_now
    AND release_job.state = 'signing'
    AND release_job.signing_request_id IS NOT NULL
    AND release_job.sign_requested_by_account_id IS NOT NULL
    AND release_job.approved_by_account_id IS NOT NULL
    AND release_job.approved_by_account_id <> release_job.sign_requested_by_account_id
    AND (
      (publisher.trust_level = 'firstParty'
        AND identity.purpose = 'MODULA_FIRST_PARTY'
        AND identity.first_party_authorized
        AND signing_grant.first_party_authorized)
      OR
      (publisher.trust_level IN ('verifiedPublisher', 'reviewedCommunity')
        AND identity.purpose = 'PUBLISHER')
    )
    AND public.greenfield_signing_job_authorized(release_job.job_id)
    AND public.greenfield_publisher_release_approved_facts_match(release_job.job_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.greenfield_module_quarantines AS quarantine
      WHERE quarantine.release_id = release_job.release_id AND quarantine.lifted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.greenfield_module_revocations AS revocation
      WHERE (revocation.scope = 'release' AND revocation.target_id = release_job.release_id)
         OR (revocation.scope = 'module' AND revocation.target_id = release_job.module_id)
         OR (revocation.scope = 'publisher' AND revocation.target_id = release_job.publisher_id)
         OR (revocation.scope = 'signingKey' AND revocation.target_id = identity.signing_key_id)
    )
  ORDER BY queue.priority, queue.created_at
  FOR UPDATE OF queue, release_job SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.background_jobs AS queue
  SET status = 'RUNNING',
      lease_owner = requested_worker_id,
      lease_expires_at = observed_now + (requested_lease_ms * INTERVAL '1 millisecond'),
      attempt_count = selected.attempt_count,
      started_at = observed_now,
      updated_at = observed_now
  WHERE queue.id = selected.queue_job_id;

  UPDATE public.greenfield_publisher_release_jobs AS release_job
  SET signing_started_at = observed_now,
      signing_identity_id = selected.identity_id,
      updated_at = observed_now,
      revision = revision + 1
  WHERE release_job.job_id = selected.release_job_id;

  INSERT INTO public.greenfield_publisher_release_signing_claims (
    transaction_id, queue_job_id, release_job_id, signing_request_id,
    worker_id, claimed_at, lease_expires_at
  ) VALUES (
    current_xid, selected.queue_job_id, selected.release_job_id,
    selected.signing_request_id, requested_worker_id, observed_now,
    observed_now + (requested_lease_ms * INTERVAL '1 millisecond')
  );

  INSERT INTO public.greenfield_publisher_signing_audit_events (
    event_id, event_type, job_id, identity_id, publisher_id, module_id,
    actor_account_id, actor_database_role, approval_sha256, statement_sha256,
    receipt, details, created_at
  ) VALUES (
    'psae_' || pg_catalog.gen_random_uuid()::TEXT,
    'signing_started', selected.release_job_id, selected.identity_id,
    selected.publisher_id, selected.module_id, NULL, SESSION_USER::NAME,
    selected.approval_sha256, NULL, '{}'::JSONB,
    pg_catalog.jsonb_build_object('signingRequestId', selected.signing_request_id, 'grantId', selected.signing_grant_id),
    observed_now
  );

  RETURN QUERY SELECT
    selected.queue_job_id::TEXT,
    selected.release_job_id::TEXT,
    selected.signing_request_id::TEXT,
    selected.publisher_id::TEXT,
    selected.module_id::TEXT,
    selected.version::TEXT,
    selected.release_id::TEXT,
    selected.approval_sha256::TEXT,
    selected.approved_facts::JSONB,
    selected.identity_id::TEXT,
    selected.signing_key_id::TEXT,
    selected.provider::TEXT,
    selected.provider_key_ref::TEXT,
    selected.identity_purpose::TEXT,
    selected.identity_first_party_authorized::BOOLEAN,
    selected.identity_valid_from::TIMESTAMPTZ,
    selected.identity_valid_until::TIMESTAMPTZ,
    selected.public_key_pem::TEXT,
    selected.public_key_fingerprint::TEXT,
    selected.attempt_count::INTEGER,
    selected.maximum_attempts::INTEGER;
END;
$$;

-- Forge submits a reviewed candidate to the normal GitHub release-job path.
-- The link fixes both the Forge review bytes and the separately fetched
-- release archive. The release approver still approves the fetched bytes.
CREATE TABLE public.greenfield_forge_release_job_links (
  job_id TEXT PRIMARY KEY REFERENCES public.greenfield_publisher_release_jobs(job_id) ON DELETE RESTRICT,
  draft_id TEXT NOT NULL REFERENCES public.forge_drafts(draft_id) ON DELETE RESTRICT,
  forge_review_id TEXT NOT NULL REFERENCES public.forge_reviews(review_id) ON DELETE RESTRICT,
  owner_account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id) ON DELETE RESTRICT,
  forge_package_sha256 TEXT NOT NULL CHECK (forge_package_sha256 ~ '^[0-9a-f]{64}$'),
  release_package_sha256 TEXT NOT NULL CHECK (release_package_sha256 ~ '^[0-9a-f]{64}$'),
  product_manifest_sha256 TEXT NOT NULL CHECK (product_manifest_sha256 ~ '^[0-9a-f]{64}$'),
  frontend_sha256 TEXT NOT NULL CHECK (frontend_sha256 ~ '^[0-9a-f]{64}$'),
  source_commit TEXT NOT NULL CHECK (source_commit ~ '^[0-9a-f]{40}$'),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (draft_id, release_package_sha256)
);
CREATE FUNCTION public.greenfield_forge_release_link_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Forge release-job links are immutable' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.forge_drafts AS draft
    JOIN public.forge_reviews AS review ON review.review_id = NEW.forge_review_id
    JOIN public.greenfield_publisher_release_jobs AS job ON job.job_id = NEW.job_id
    WHERE draft.draft_id = NEW.draft_id AND draft.owner_account_id = NEW.owner_account_id
      AND draft.status = 'approved' AND draft.package_sha256 = NEW.forge_package_sha256
      AND review.draft_id = draft.draft_id AND review.decision = 'approved'
      AND review.package_sha256 = draft.package_sha256
      AND job.created_by_account_id = NEW.owner_account_id
      AND job.module_id = draft.module_id AND job.state = 'created'
  ) THEN
    RAISE EXCEPTION 'Forge candidate is not the approved job owner and bytes' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_forge_release_link_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.greenfield_forge_release_job_links
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_forge_release_link_guard();
CREATE FUNCTION public.greenfield_forge_job_digest_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE link public.greenfield_forge_release_job_links%ROWTYPE;
BEGIN
  SELECT * INTO link FROM public.greenfield_forge_release_job_links WHERE job_id = NEW.job_id;
  IF link.job_id IS NOT NULL AND NEW.state NOT IN ('created', 'fetching', 'validating', 'failed', 'validation_failed', 'cancelled')
     AND (NEW.artifact_sha256 IS DISTINCT FROM link.release_package_sha256
       OR NEW.source_commit IS DISTINCT FROM link.source_commit) THEN
    RAISE EXCEPTION 'Forge job no longer matches its submitted release bytes' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_forge_job_digest_guard
  AFTER UPDATE ON public.greenfield_publisher_release_jobs
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_forge_job_digest_guard();
REVOKE ALL ON public.greenfield_forge_release_job_links FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT ON public.greenfield_forge_release_job_links TO modula_api;
GRANT SELECT ON public.greenfield_forge_release_job_links TO modula_backup;
REVOKE ALL ON FUNCTION public.greenfield_builder_publish_paid(TEXT),
  public.greenfield_online_publication_grant_guard(),
  public.greenfield_forge_release_link_guard(),
  public.greenfield_forge_job_digest_guard() FROM PUBLIC;

-- The browser approval surface may only exercise the restricted approver
-- principal for its own authenticated account. The principal lookup is bound
-- to SESSION_USER; an API caller cannot supply a different actor identity.
CREATE FUNCTION public.greenfield_release_approver_record_authenticated(
  requested_actor_id TEXT, requested_job_id TEXT, expected_candidate_sha256 TEXT,
  requested_evidence_reference TEXT
)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF requested_actor_id IS DISTINCT FROM public.greenfield_publisher_authority_actor('RELEASE_APPROVER')
     OR pg_catalog.has_function_privilege(SESSION_USER::NAME,
       'public.greenfield_signing_grant_issue(text,text,text,boolean,boolean,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated approver does not match the restricted principal'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.greenfield_release_approver_record(
    requested_job_id, expected_candidate_sha256, 'signing-human-review-v1',
    requested_evidence_reference, 'GOVERNANCE_DECISION'
  );
END;
$$;
CREATE FUNCTION public.greenfield_release_approver_invalidate_authenticated(
  requested_actor_id TEXT, requested_job_id TEXT, requested_reason TEXT
)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF requested_actor_id IS DISTINCT FROM public.greenfield_publisher_authority_actor('RELEASE_APPROVER')
     OR pg_catalog.has_function_privilege(SESSION_USER::NAME,
       'public.greenfield_signing_grant_issue(text,text,text,boolean,boolean,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated approver does not match the restricted principal'
      USING ERRCODE = '42501';
  END IF;
  RETURN public.greenfield_release_approver_invalidate(requested_job_id, requested_reason);
END;
$$;
REVOKE ALL ON FUNCTION public.greenfield_release_approver_record_authenticated(TEXT,TEXT,TEXT,TEXT),
  public.greenfield_release_approver_invalidate_authenticated(TEXT,TEXT,TEXT)
  FROM PUBLIC, modula_api, modula_worker;

CREATE TABLE public.greenfield_release_approver_principal_events (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  database_role NAME NOT NULL,
  account_id TEXT NOT NULL REFERENCES public.greenfield_accounts(account_id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK (event_type IN ('BOUND', 'REVOKED')),
  actor_database_role NAME NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
CREATE FUNCTION public.greenfield_release_approver_principal_event_guard()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'approver principal history is append-only'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.actor_database_role IS DISTINCT FROM SESSION_USER::NAME THEN
    RAISE EXCEPTION 'approver principal history is append-only and migrator-owned'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER greenfield_release_approver_principal_event_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.greenfield_release_approver_principal_events
  FOR EACH ROW EXECUTE FUNCTION public.greenfield_release_approver_principal_event_guard();
REVOKE ALL ON TABLE public.greenfield_release_approver_principal_events
  FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON TABLE public.greenfield_release_approver_principal_events TO modula_backup;
REVOKE ALL ON FUNCTION public.greenfield_release_approver_principal_event_guard() FROM PUBLIC;

INSERT INTO public.schema_metadata (key, value) VALUES ('schema_version', '182')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = pg_catalog.now();
