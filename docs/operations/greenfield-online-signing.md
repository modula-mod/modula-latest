# GreenField online publisher signing

Status: local implementation and rollout design only. Nothing in this document authorizes production deployment, key creation, database writes, release publication or feature enablement.

## Issuance lifecycle candidate (migration 186)

Migration `186_publisher_signing_issuance` is a forward-only cutover from the
historical per-product authorization rows in 091 to publisher-scoped grant
episodes. It follows `185_explainable_notifications`; apply the full migration
chain through 185 before this cutover. It preserves
091 for history; API checks, the restricted runner claim,
execution-time checks and publication use only the new episode. A grant covers
one publisher and account, while each job must still have an ACTIVE product
owned by its requester, a verified namespace and a challenged GitHub source.
The job binds the episode ID and product signing epoch. Grant suspension,
revocation, expiry, ownership transfer and product suspension close every
unpublished job at the next database transition. A publication transaction
locks its grant episode and checks it again before the catalogue write.

Normal episodes last 365 days; a first third-party probationary episode lasts
30 days; a standard third-party episode requires a completed, uninterrupted
30-day probationary period. Both require an end date. A revoked episode is terminal. Renewal
closes the old row and creates a new ID and append-only event in one locked
transaction. Expired episodes are marked EXPIRED with an audit event on the
next operator list or issuance; signing and publication reject them immediately
at the validity deadline. The normal annual grant does not itself prove payment. For a
third-party online release, publication also requires an ACTIVE annual
`modula.builder.publish.annual` entitlement with capability `builder.publish`,
€10 commercial terms, a current verified external billing receipt and an
ACTIVE payment adapter. Probationary grants permit preview but cannot publish.
The existing billing receipt writer is not independently restricted by this
migration; third-party financial readiness requires a separate billing review.
Builder payout accounting and its dual operator/builder switch are not in this
signing change.

A read-only container inspection on 2026-12-06 found the production Vault
token file readable in the API and generic worker containers as well as the
signing runner. The candidate Compose change removes that mount and the Vault
private network from API and generic worker. The signing runner alone retains
the signing token mount and Vault private network. Deployment must verify the
resulting mount and network isolation before enabling a pilot; the source
change does not alter running containers.

Compose also requires separate production environment files for the release
preparer, trust verifier, publication authority and signing runner. Provision
`/etc/modula/greenfield-release-preparer.env`,
`/etc/modula/greenfield-trust-verifier.env`,
`/etc/modula/greenfield-publication-authority.env` and
`/etc/modula/greenfield-signing-runner.env` before a deployment. Each must
contain only its own database role credential and required non-privileged
configuration; the signing-runner file alone carries the Vault provider
settings. The preparer still requires its ordinary API database URL and
release-source settings. Check the effective container environment by
variable presence and role identity without printing values. Missing files
are a deployment blocker.

Two distinct grantor database logins are required:
`MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL` and
`MODULA_SIGNING_GRANTOR_MUSE_DATABASE_URL`. The operator API uses the
authenticated handle to select the matching credential. Each login is bound
to its own account by `publisher-signing-authorization-grants.sql`, with only
the fixed grant functions executable and no table DML. The separate
`MODULA_PUBLISHER_GOVERNANCE_DATABASE_URL` must be the existing restricted
publisher-trust principal. Ordinary API and worker credentials cannot write
grants, audit events, product state or verified source evidence. All values
must be supplied from the environment's secret source; report presence and
database role identity only.

The `sign.modula.digital` page is built in the separate `modula-native-web`
repository and must be reviewed and deployed independently. This backend
exposes authenticated admin list, issue, suspend, resume and revoke routes
under `/v1/admin/signing/grants`. The new human review routes under
`/v1/admin/signing/approval-candidates/:jobId` disclose the exact candidate
facts to the configured independent account and record or invalidate approval
through a dedicated restricted database principal. A strong recent session
(passkey or password plus TOTP) is required for every write. Product owners
can request activation, suspension and transfer;
the recipient accepts a transfer; an independent operator decides it. A
transfer suspends the product, invalidates jobs, rotates its source challenge
and requires new source verification before reactivation. Source verification
fetches the repository and a matching `.well-known/modula-signing-source.json`
challenge from GitHub before the publisher-trust principal records evidence.
The Forge `/v1/forge/drafts/:id/submit-release-job` route accepts an exact
GitHub archive digest, re-derives the approved Forge candidate, verifies the
archive, MPS, frontend, repository, tag and commit, then queues the normal
release job. The archive must already be packaged and uploaded; this route
does not upload it, sign it or approve it. A fresh release-job approval is
required for the verified archive bytes.

The grantor and release approver ordinarily differ. The database job gate and
API enforce this, with the narrow founder exception described below. For Vault
Notes rc.6, if Andrei grants Muse, his older approval cannot be reused: the
authorized approver must invalidate it, Muse must validate the job again, and
the approver must record a fresh decision for the exact candidate. A grantor
agent does not count as a second human. Identity/key enrollment remains a
separate two-human procedure: record a proposed publisher, purpose, Vault key
public fingerprint and validity window; obtain independent human approval;
read the Vault public key again at execution; register only its public half;
record the authority event and independently verify the fingerprint. No
private key or Vault token belongs in this evidence.

Migration 186 reserves `modula-approver-01` through `modula-approver-15` as
inactive handle slots only. It creates no accounts, mailboxes, credentials or
approval authority. Each slot needs a separately identified human, their own
verified email and strong authentication, and a reviewed claim and authority
assignment before it can approve a release.

For the first independent approver, set
`MODULA_RELEASE_APPROVER_HUMAN_ACCOUNT_ID` to the verified human account and
`MODULA_RELEASE_APPROVER_HUMAN_DATABASE_URL` to a separate
`r2_release_approver_human` login. Provision it only after that account has
its own verified email and active passkey or TOTP, using
`ops/security/provision-independent-release-approver.sql` with the account ID,
handle and expected email. The script refuses authority overlap, rebinds and
inherited role memberships; it appends a principal-binding event. The API
holds this credential while enabled, which adds a privileged secret to the API
process; independent security review must evaluate that residual risk before
the pilot. A human must still review the immutable candidate and supply a
review evidence reference. A dummy account, shared credentials or an agent
attestation cannot replace that human act.

Migration 187 adds an explicit founder exception for `modula` first-party
releases: `@modula.digital` may issue a grant to another builder and approve
that builder's exact candidate. The same account still cannot grant to itself,
create or request signing for a release it approves, verify its own signature,
or publish directly. This removes account-level grantor/approver separation for
this narrow case and is a deliberate governance trade-off. It requires the
separate `r2_release_approver_founder` login, active principal binding and
recorded exact-candidate decision from that role. Provision it with
`ops/security/provision-founder-release-approver.sql` only after
`@modula.digital` has a verified email, an active passkey or TOTP, and an
active Andrei grantor binding. Configure
`MODULA_RELEASE_APPROVER_FOUNDER_ACCOUNT_ID` and
`MODULA_RELEASE_APPROVER_FOUNDER_DATABASE_URL` in the API process. The
existing independent human approver remains available. The founder credential
in the API process adds to credential concentration and needs an explicit
deployment review. If the founder role is absent, same-account approval fails
closed at sign request and at the database runner gate.

Disposable acceptance uses a fresh PostgreSQL instance migrated through 187,
the eight original authority roles and the two new grantor logins. Seed the
test actor accounts and apply both role installers. Run the lifecycle and
canonical runner suites with zero skips, then the Forge suite in its separate
disposable database. Local test completion is distinct from independent
security review, human governance, merge/CI, deployment and production pilot.
Before a pilot, verify the signing runner has the provider configuration and
restricted credentials by presence and role identity, confirm Vault policy
and run the first grant through the authenticated operator route. After a
governed first-party publication, verify Product Hub retrieval and installation
on a physical device. No production readiness follows from this local code.

## Reused security boundaries

GREENFIELD-SIGNER-01 extends, rather than replaces, the existing publisher release system:

- `modula.publisher-release.v1`, canonical JSON, the registry-owned statement builder and Ed25519 verification remain unchanged.
- `greenfield_publisher_signing_keys`, key events, release-signature rows and signing-key revocations remain the authoritative public-key trust system.
- the Publisher Release Console ownership checks, release jobs, `background_jobs` queue and dedicated publisher runner remain the only online workflow.
- GitHub release provenance, package digest validation, manifest validation, MPS ingestion, permission deltas and immutable release uniqueness remain mandatory.
- Developer Programme profiles, memberships, publisher owners, developer products, source connections and verified namespace rows are reused as independent authorization facts.

The audit also closed a privilege-escalation path: a manifest can no longer create or elevate a verified first-party publisher or claim a reserved namespace. First-party status and reserved namespaces must already be verified in registry policy.

## Architecture and trust model

The API approves only an existing validated release job. It never accepts bytes, a digest, a provider key reference or a key ID from a builder. The worker refetches the immutable release, reconstructs all statement facts, resolves exactly one publisher-scoped identity from PostgreSQL policy and asks the provider to sign the existing v1 statement bytes. It then verifies the result twice: once through the provider public key and once through the registry public-key service. Only the latter verified result is ingested and made ready for publication.

The statement binds publisher ID, product/module ID, version, source repository and SHA, release tag, artifact checksum, adapter-manifest checksum, product-manifest checksum, frontend checksum and registry-authorized signing key ID. Approval uses the same facts without a key ID. Changing any fact after approval changes the approval digest and requires complete revalidation.

PostgreSQL stores only public keys, provider references, validity policy, grants, receipts and audit facts. Vault stores the private Ed25519 material. Private material must never enter PostgreSQL, source control, container images, application logs or API responses.

Each publisher has a separate provider key and active registry identity. Modula first-party signing uses a distinct `MODULA_FIRST_PARTY` identity and requires all of the following independently:

- a verified, active `firstParty` publisher;
- authoritative verified ownership of the reserved namespace;
- a first-party-authorized publisher-scoped grant for the requesting builder,
  plus active product ownership and verified source for the exact job;
- a first-party-authorized online identity backed by the distinct Modula key.

Publisher ownership alone is never first-party authority.

## Production provider design

The production implementation is HashiCorp Vault Transit with a non-exportable Ed25519 key per publisher. Vault should run as an HA cluster on a private network, with integrated storage replication, TLS/mTLS, automatic unseal backed by a separately controlled KMS/HSM, encrypted snapshots and tested disaster recovery. Do not import or copy the existing offline Mac key. Create a new online key for the pilot.

The release worker receives a short-lived renewable Vault workload token through an absolute, memory-backed token file maintained by Vault Agent or the workload platform. No static Vault token is placed in environment variables. The worker policy is limited to read metadata and sign on the single enrolled key paths. A separate human-controlled operator policy owns key creation, rotation and policy removal. The API process does not need network access to Vault.

Supported configuration is disabled by default:

- `MODULA_ONLINE_SIGNING_ENABLED=true`
- `MODULA_SIGNING_PROVIDER=vault-transit`
- `MODULA_SIGNING_VAULT_ADDR=https://private-vault-endpoint`
- `MODULA_SIGNING_VAULT_TOKEN_FILE=/run/secrets/modula-signing-vault-token`
- `MODULA_SIGNING_VAULT_MOUNT=transit` (optional)
- `MODULA_SIGNING_VAULT_NAMESPACE=...` (optional)

In the production Compose layout, the source at
`/dev/shm/modula-production-signing-vault/token` is a directory mounted at
`/run/signing-token`; its token file is `/run/signing-token/token`. Set the
runner's token-file variable to that file and verify its presence and mode
without reading or logging the token. Only the signing runner receives this
mount and the private Vault network.

### Production runner restart checks

The private production signing network reserves addresses ending in .2 for
Vault, .3 for Vault Agent and .4 for the single signing runner. Confirm the
external subnet and these reservations before replacing the runner. Dynamic
allocation can prevent Vault from restarting if the runner comes up first.

On the production host, confirm both the Agent and runner use UID 999 and
that the sink is a directory on tmpfs. Install the boot-time directory rule
before recreating the runner. Run each command from the approved checkout.

```sh
install -m 0644 ops/docker/modula-signing-vault.conf /etc/tmpfiles.d/modula-signing-vault.conf
systemd-tmpfiles --create /etc/tmpfiles.d/modula-signing-vault.conf
stat -c '%a %u:%g %n' /dev/shm/modula-production-signing-vault /dev/shm/modula-production-signing-vault/token
```

Expect mode 0700 on both directories, root ownership of the parent and
999:999 on the Agent directory. Compose refuses to create the directory.
The rule restores directory permissions only. A reboot still requires
custodian recovery and a fresh Agent login. Keep credentials out of the
checkout and environment files. A file can outlive its lease. Verify the
public key through the runner after renewal and before the release window.

### Founder recovery checks

Sign in at [Signing recovery](https://sign.modula.digital/?tab=recovery) with the configured founder account. Confirm your identity and choose **Check status**. Each successful read creates an audit event. The API requires a recent strong session, the bound account ID, active status, the founder handle and configured admin access.

The signing runner samples [Vault health](https://developer.hashicorp.com/vault/api-docs/system/health) every 30 seconds with a credential-free HTTPS HEAD. It checks for a readable, nonempty workload token file without opening it. The API has a read-only mount of the separate `signing_health` volume. Missing, malformed, future or older-than-90-second samples yield unknown status. A present file says nothing about token validity or key access. No job consumes this telemetry.

1. For a sealed Vault, authorized custodians follow the existing cluster's unseal procedure on the trusted operator console. Keep key shares and recovery material out of Signing, chat and command arguments. Stop on an unexpected uninitialized cluster. Do not initialize a new one or rerun the bootstrap script.
2. Once Vault is active, restore Vault Agent authentication through the approved operator process if the workload credential is unavailable. Check again after one sampling interval. Never copy a token into the API or the web app.
3. For stale or unknown samples, check the signing runner, its isolated network, trusted CA and shared volume permissions. Confirm the clocks agree. A green container health check alone cannot establish Vault availability.
4. To prove operation, use the normal grant, exact approval, runner, verifier and publication workflow. Record the verified receipt and test installation separately.

The original PostgreSQL authorization boundary uses eight mutually isolated
login roles; migration 186 adds two individually bound grantor logins.
Store each URL in the environment-specific secret source; never place a literal
credential in this document, source control, an image, or a shared process
environment:

- `MODULA_SIGNING_RUNNER_DATABASE_URL` (`r2_signing_runner`)
- `MODULA_RELEASE_APPROVER_DATABASE_URL` (`r2_release_approver`, original CLI authority)
- `MODULA_RELEASE_APPROVER_HUMAN_DATABASE_URL` (`r2_release_approver_human`, optional until independent account is provisioned)
- `MODULA_TRUST_VERIFIER_DATABASE_URL` (`r2_trust_verifier`)
- `MODULA_PUBLICATION_AUTHORITY_DATABASE_URL` (`r2_publication_authority`)
- `MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL` (`r3a_publisher_trust_authority`)
- `MODULA_SIGNING_IDENTITY_AUTHORITY_DATABASE_URL` (`r3a2_signing_identity_authority`)
- `MODULA_QUARANTINE_AUTHORITY_DATABASE_URL` (`r3a2_quarantine_authority`)
- `MODULA_REVOCATION_AUTHORITY_DATABASE_URL` (`r3a3_revocation_authority`)

The API, generic worker, migrator, backup and readonly URLs remain separate from
all authority URLs. The release approver, signing runner, trust verifier
and publication authority run with only their corresponding connection. The
publisher-trust, signing-identity, quarantine and revocation connections are
operator/control-plane credentials and must not be inherited by the API or
generic worker. Production readiness checks report each secret-backed value only
as `PRESENT`, `MISSING` or `DISABLED`; this local mission does not create them.

Fresh development and CI database bootstrap supplies the matching provisioning
inputs `MODULA_SIGNING_RUNNER_PASSWORD`, `MODULA_RELEASE_APPROVER_PASSWORD`,
`MODULA_TRUST_VERIFIER_PASSWORD`, `MODULA_PUBLICATION_AUTHORITY_PASSWORD`,
`MODULA_PUBLISHER_TRUST_AUTHORITY_PASSWORD`,
`MODULA_SIGNING_IDENTITY_AUTHORITY_PASSWORD`,
`MODULA_QUARANTINE_AUTHORITY_PASSWORD`,
`MODULA_REVOCATION_AUTHORITY_PASSWORD`,
`MODULA_SIGNING_GRANTOR_ANDREI_PASSWORD` and
`MODULA_SIGNING_GRANTOR_MUSE_PASSWORD` to
`ops/docker/postgres/init-roles.sh`. They must be ten distinct generated
values outside disposable CI. The bootstrap creates restricted logins only;
after migrations, an operator seeds the authority actor accounts and applies
`ops/security/publisher-release-runner-grants.sql`. Do not place production
values in a Compose file or use CI fixture credentials outside its disposable
PostgreSQL service.

The Vault key must be `ed25519`, `exportable=false` and `allow_plaintext_backup=false`. Transit receives base64-encoded canonical statement bytes with `prehashed=false`, producing standard Ed25519 signatures compatible with existing offline releases.

## Enrollment and rotation

Enrollment is an operator action through `PublisherOnlineSigningIdentityService`, not a publisher route. The service verifies the registry operator, publisher purpose and first-party policy, reads the provider public key, registers only its SPKI public half, creates the publisher binding and appends an immutable `identity_registered` event. Identity validity is positive and limited to 397 days. Production policy should normally use a shorter window with alerts at 60, 30, 14 and 7 days.

Rotation creates a new provider key version, registers a new public key ID through the existing rotation chain, atomically rebinds the identity and emits `identity_rotated`. If external rotation succeeds but the registry transaction fails, public-key mismatch makes signing fail closed until an operator repairs or revokes the identity. Old signatures remain evidence and follow the existing observed-at rotation rules.

Suspension immediately removes an identity from resolution without revoking historical signatures. Revocation first revokes the authoritative registry public key and identity, then invokes the provider control. This ordering remains fail-closed during a provider outage. Vault Transit does not provide a safe per-key disable operation, so the operator must also remove that named sign path from the worker policy.

Back up Vault through encrypted, access-controlled integrated-storage snapshots and DR replication. Test restoration into an isolated recovery cluster. PostgreSQL backups preserve public bindings, receipts and audit events but cannot restore signing capability. If Vault key material is unrecoverable, enroll a new key ID, revoke the lost identity and revalidate every not-yet-published release.

## Monitoring and emergency shutdown

Alert on provider unavailability, Vault 403/404/5xx responses, public-key mismatch, expired or near-expiry identities, signing retries, `signing_failed`, approval invalidations, unusual per-actor request volume, attempted arbitrary fields, revoked-key use and publication refusal. Correlate the release job ID, signing request ID, identity ID, statement hash and receipt ID; never log statement payloads, signatures as credentials, Vault tokens or private material.

Emergency shutdown sequence:

1. Disable `MODULA_ONLINE_SIGNING_ENABLED` for API and worker and stop only the publisher signing consumer.
2. Suspend or revoke affected identities and registry public keys.
3. Remove Vault sign capabilities for affected key paths and revoke workload tokens.
4. Leave queued jobs closed; do not convert them to publication jobs.
5. Preserve Vault, database and service audit evidence.
6. Determine the last trusted signature time and affected statement hashes.
7. Rotate to a new key ID, register its public half and revalidate pending releases before resuming.

For confirmed compromise, revoke rather than suspend. Existing release signature rows are retained but become `revokedKey`; no new publication may rely on them. Registry revocation remains authoritative even if Vault is unavailable.

## Feature-flagged rollout

1. Deploy Vault and networking with signing disabled; test HA, snapshot restore, token renewal and emergency policy removal.
2. Apply the normal forward migration lineage through
   `186_publisher_signing_issuance`; do not edit or replay migration 091.
   Verify API, worker, backup, migrator and authority-role privileges.
3. Provision the eight original distinct, membership-isolated database logins.
   On an existing database, create the two new grantor logins with
   `ops/security/provision-publisher-signing-grantor-roles.sql`, taking their
   passwords from the protected secret source through `psql`'s `\getenv`.
   Supply distinct Andrei and Muse account IDs and apply
   `ops/security/publisher-release-runner-grants.sql` and
   `ops/security/publisher-signing-authorization-grants.sql` with distinct
   actor accounts. Verify the authority-role closure and fixed-function grants.
4. Create a new, distinct Modula online Ed25519 key; register its public half and first-party policy through two-person operator review.
5. Enable a Modula-only pilot for one non-public release candidate. Keep offline verification compatibility and do not replace the offline key.
6. Review receipts, alerts, latency, retry behavior, revocation drills and audit completeness.
7. Expand to selected third-party publishers with separate Vault keys,
   publisher-scoped expiring grant episodes, per-job product/source checks and
   verified annual payment. Keep the 30-day probationary episode preview-only.
8. Expand generally only after security review, operational acceptance and an emergency shutdown exercise.

Roll back the feature flag and application processes before any database recovery. Migrations 093 through 095 and 186 are forward-only security boundaries: their automated down migrations fail closed and must not be represented as successful rollback. Recover with an independently reviewed forward migration or a controlled backup restore that preserves governance history. The older 091 down migration remains a destructive, pre-real-data-only procedure as documented below; it never publishes a release.

## Local verification

All database commands must target a disposable PostgreSQL instance.

```sh
CI=true pnpm --filter @modula/greenfield-api... build
```

```sh
CI=true pnpm --filter @modula/greenfield-api exec vitest run tests/publisher-signing-provider.test.ts tests/greenfield-signer.vault-notes-fixture.test.ts
```

```sh
MODULA_TEST_DATABASE_URL=postgresql://... CI=true pnpm --filter @modula/greenfield-api exec vitest run tests/publisher-first-party-policy.test.ts tests/publisher-console.release-jobs.test.ts --maxWorkers=1 --no-file-parallelism
```

```sh
MODULA_TEST_DATABASE_URL=postgresql://... MODULA_TEST_ADMIN_DATABASE_URL=postgresql://... CI=true pnpm --filter @modula/greenfield-api exec vitest run tests/api-fix-01.migration.test.ts tests/greenfield-backend-v1.migration-ledger-security.test.ts --maxWorkers=1 --no-file-parallelism
```

After a disposable database has been migrated, provision the eight restricted
roles, seed the six non-production authority actor accounts, and apply
`ops/security/publisher-release-runner-grants.sql`. Then supply all twelve test
connections (`MODULA_TEST_DATABASE_URL`, `MODULA_TEST_DATABASE_ADMIN_URL`, the
eight authority URLs, `MODULA_API_DATABASE_URL`, and
`MODULA_WORKER_DATABASE_URL`) and run the canonical boundary with the zero-skip
report guard:

```sh
CI=true pnpm --filter @modula/greenfield-api exec vitest run tests/publisher-release-runner-boundary.test.ts --maxWorkers=1 --no-file-parallelism --reporter=default --reporter=json --outputFile.json=/tmp/publisher-signing-boundary-vitest.json
```

```sh
node scripts/assert-vitest-db-suites-ran.mjs /tmp/publisher-signing-boundary-vitest.json tests/publisher-release-runner-boundary.test.ts
```

## Vault Notes compatibility fixture

The non-production Vault Notes `2.1.0-rc.4` fixture uses artifact SHA-256 `727c718436f97baf9562d3bc0562c24704362a1962c97704c409f1ecdb7b5aca` and temporary disposable test material. With signing key ID `fixture-vault-notes-online-2026-01`, the canonical `modula.publisher-release.v1` statement SHA-256 is `6995c0114955b13121bd06024dacdb49acee1557d0cd332b08cd7cc4f69a597a`.

That digest changes when the authorized online key ID changes. The fixture signature is not an official Modula signature, is not registered in production and must not be published or substituted for the offline signature.

## GF-SIGN-01: migration number 091 and rollback

PR #165 originally shipped this schema as `089_greenfield_online_signing_authority`, cut from a base before
`089_messaging_v3` and `090_calls_v1` landed on main. The runner (`src/database/migrate.ts`) orders up
migrations by filename and records the file stem in `schema_migrations`; there is no separate registry or
manifest. The only other places that pin migration identity are the ledger tests
(`tests/api-fix-01.migration.test.ts`, `tests/greenfield-backend-v1.migration-ledger-security.test.ts`) and
the generated API atlas. The schema is restaged unchanged as `091_greenfield_online_signing_authority`, which
is the next free number. It writes `schema_version = '091'` and its `.down.sql` restores `'090'`. 091 touches
only publisher signing objects, the `greenfield_publisher_release_jobs` signing columns and constraints, and
`publisher.release-job.sign` background jobs. It touches no messaging (089) or calls (090) objects.

The old id `089_greenfield_online_signing_authority` was never merged to main. A disposable database that
applied it from the #165 branch reports that id as `unknown` in `migrateStatus`. Rebuild that database, or run
the #165 down migration from that branch first. Do not rename a ledger row, and do not add the old id to
`KNOWN_LEGACY_MIGRATIONS` without architecture approval.

Rollback of 091 (staging and disposable databases; production only with owner approval):

1. Roll back the feature first. Set `MODULA_ONLINE_SIGNING_ENABLED=false` for the API and worker, and stop the
   publisher signing consumer.
2. Take a backup before any schema rollback, and keep it with the audit evidence. Use `pg_dump` with `-t` for
   `greenfield_publisher_online_signing_identities`, `greenfield_publisher_signing_authorizations` and
   `greenfield_publisher_signing_audit_events`, plus the signing columns of `greenfield_publisher_release_jobs`.
3. Roll back only while 091 is the ledger tip: `pnpm --filter @modula/greenfield-api db:rollback` runs once
   and removes 091. Never roll back 090 or 089 to reach 091.
4. Verify that `schema_version` is `090`, that `migrateStatus` reports `pending = [091_greenfield_online_signing_authority]`,
   and that the calls and messaging v3 tables are still present.

The `.down.sql` is destructive. It drops the online identities, the authorizations and the append-only signing
audit trail. It drops the release-job approval, request and receipt columns. It cancels queued sign jobs and
moves `ready_for_signing`, `signing` and `signing_failed` jobs to `failed`. It never publishes a release.
Registry public keys, signing-key events and release-signature rows from earlier migrations are retained.
After any real online signature exists, prefer a forward-fix migration. The down migration does not recover
audit facts, and only the backup in step 2 preserves them.

## GF-SIGNER-R3A: migration 092 authority boundary

Migration `092_publisher_release_runner_boundary` removes release-governance authority from the legacy
`modula_api` and `modula_worker` roles. The API retains the ordinary publisher operations required to create
pending release facts. The worker retains read access required for unrelated background processing. Neither
role can assign publisher trust, publish registry projections, mark signature evidence verified, write release
approvals or manufacture authorization-class signing audit events.

The migration exposes only fixed `SECURITY DEFINER` transitions to five distinct login roles:

- the release approver binds approval to the current immutable release facts;
- the signing runner claims approved work and may submit only pending signing evidence;
- the trust verifier independently records the verification decision;
- the publication authority publishes only verified work and its registry projections;
- the publisher-trust authority changes publisher trust under optimistic state checks and verified namespace policy.

Audit event timestamps and database-role provenance are generated by PostgreSQL. Authorization-class event
identities must match the underlying transition, and the audit table remains append-only to ordinary services.
The authority grant script rejects superuser, role-creator, database-creator, replication and `BYPASSRLS`
roles, and binds authority to `SESSION_USER`; `SET ROLE` does not confer the boundary.

Legacy synchronous release and retrofit-signing code that writes a pre-verified signature or published state
through the shared API connection is intentionally rejected after 092. Integrate those entry points with the
approval, pending-evidence, independent-verification and publication-authority stages before enabling them.
Do not restore broad table DML to preserve that older shortcut.

The 092 down migration restores the 091-era grants and functions so an isolated migration-cycle rehearsal is
possible. It intentionally preserves the additive audit provenance column and event enum value: rollback must
not erase already-recorded audit evidence. For any deployed environment with real events, prefer a forward fix.

## GF-SIGNER-R3A3: migration 094 governance hardening

Migration `094_publisher_signing_governance_hardening` is additive and forward-only. It preserves migrations
091, 092 and 093 and leaves existing signing-key, revocation, quarantine and quarantine-event facts unchanged.
It adds immutable key- and identity-lifecycle transition evidence, binds key registration, rotation and
revocation to the signing-identity authority, and makes revoked keys and identities terminal. Ordinary API and
worker roles have no direct key, key-event, identity, revocation or quarantine mutation privileges.

Revocation and quarantine creation are separate fixed authority operations. PostgreSQL derives actor, database
role and timestamp facts from the authenticated `SESSION_USER` principal. Revocation targets and ownership are
validated before an append-only record is created; exact repeated requests are idempotent, while attempts to
replace actor or reason facts fail. Quarantine creation and lifting remain distinct operations, and multiple
active quarantines continue to block release restoration.

The restricted-role installer checks PostgreSQL's actual membership closure and effective privileges. Each of
the eight authority roles must be distinct, restricted and unable to inherit or assume any other role. A
non-administrative role cannot inherit or assume any protected authority. The installer removes table, column, sequence,
schema-creation and ambient function privileges, revokes protected functions from `PUBLIC`, grants only each
role's fixed operations, validates the resulting closure and commits atomically.

Do not automate a downgrade across 095, 094 or 093. All three `.down.sql` files deliberately raise an authorization
error before changing schema or grants. If application rollback is required, disable online signing and the
authority consumers while retaining the hardened schema. If schema recovery is unavoidable, use a separately
reviewed forward correction or restore a verified backup into an isolated environment first; preserve all
append-only governance evidence and re-run the restricted-role installer before activation.

## GREENFIELD-SIGNER-FINISH: migration 095 and PR #205 ownership

Migration `095_publisher_signing_integration_completion` is a forward-only
correction for atomic, concurrent revocation replay. It serializes only the
immutable revocation target key and preserves the 092-094 authorization model.
Its down migration deliberately fails before changing the ledger or boundary.

At the integration baseline, main ends at 091 and the signer candidate owns
092-095. Open PR #205 independently owns `092_social_gaps_v1`,
`093_messaging_features_4` and `094_messaging_expiry_index_concurrently`; it is
not part of this candidate and must not be merged as numbered. If the signer
candidate lands first, the PR #205 owner must reconcile its migrations as the
next free sequence, 096-098, preserving the exact no-transaction directive on
the concurrent-index migration. The current signer runner has no
no-transaction migration because this candidate contains no `CREATE INDEX
CONCURRENTLY`; before a later 098 can be applied, port and verify PR #205's
session-lock/no-transaction runner support and its unit and PostgreSQL tests.
Never rename an already-applied ledger row, overwrite a merged migration, or
alter PR #205 as part of signer activation.
