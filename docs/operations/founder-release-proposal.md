# A time-limited founder release policy

**Proposed for review · Disabled**
**Owner for a decision** · Modula governance and independent security reviewer
**Scope** · One first-party module, panel or game package per authorization

This is a proposal only. The deployed rules in migrations 186 and 187 continue to apply. Today the founder can grant and approve another builder’s eligible release. When the founder builds, the builder must obtain a grant and approval from other eligible actors. An agent, a second login controlled by the founder or a general approval message cannot fill these roles.

## Decision requested

During a limited launch period, should the verified founder be allowed to request signing and explicitly approve **one exact build they created**? This removes the independent human check for that build. A compromise of one founder session plus its authenticators could result in distribution of a malicious first-party package. Time limits, additional authentication and auditing reduce exposure but cannot restore independent judgement.

The default recommendation is to keep independent approval. If governance accepts the added risk, approve the following limits explicitly and record the reason, reviewer, accountable owner, eligible publisher, start and stop times. Do not enable a pilot through a UI preference or a change to the admin-handle list.

## Proposed limits

| Control | Proposed rule |
| --- | --- |
| Eligibility | One immutable founder account ID, active and verified, with strong authentication, active profile and programme, verified ownership of the exact first-party product under the Modula publisher and an independently verified GitHub source and namespace. |
| Rollout | Disabled by default. A reviewed policy version and an operator activation record expire after at most 30 days. No automatic renewal, no delegation and one open authorization at a time. |
| Candidate | One validated job and one version. Bind publisher, product, owner epoch, source connection and proof revision, repository, tag, full commit, package, manifest and statement digests, permission changes, channel, signing identity and key version. Bind the exact canonical candidate digest and immutable policy version. |
| Confirmation | Display all consequential facts and permission changes before requesting a fresh phishing-resistant passkey challenge bound to the job and digest. Require recent MFA within five minutes and an explicit reason and review evidence. An existing TOTP session alone cannot approve a pilot build. |
| Window | Single use, at most ten minutes from confirmation. All windows use database time. Expiry, cancellation, changed inputs or disabled policy stop further work immediately. A later attempt needs new review. |
| Distribution | One explicit publication confirmation against the independently verified receipt and same package digest before expiry. All eligibility, entitlement, quarantine, revocation and billing gates still apply. |
| Scope exclusions | No third-party product, unrestricted publisher-wide self-grant, additional grantor, certificate, key management, Vault recovery, ownership change or database access. |

The founder must never receive a standing self-grant. A future design would need a new, narrowly scoped authorization type with a reviewed forward-only migration. Preserve every existing ordinary grant constraint. Do not grant the API or worker direct writes or give approvers access to Vault.

## Operator experience if approved

1. Open **My publishing** and load the validated release. Show an unavailable reason if policy, account, product, key, entitlement or verification requirements fail.
2. Open **Review my exact build**. Inspect the source and artifact hashes, channel, permission changes, one-use limit, expiry and warning about losing independent review. Enter the review evidence and reason. Confirm the bound challenge using your own authenticator.
3. Choose **Request online signature**. Only the restricted runner can call Vault. Atomically claim the authorization once. Concurrent requests and replay of the same proof must fail.
4. Wait for the independent trust verifier. Check the receipt against the approved digest. Choose **Confirm publication** and complete a separate fresh challenge for publication. The publication authority rechecks the policy, evidence, account, exact grant, trust and expiry within its transaction.
5. Check the published version with a second eligible account and record the device result. A successful signature alone does not demonstrate installation.

## Enforcement and evidence

- Check the same authorization ID, version, expiry, eligibility and candidate at the API, runner claim, immediately before signing, receipt acceptance and publication. Keep the signer, verifier and publication roles separate. An in-flight Vault response after invalidation must be discarded.
- Record proposal, review, activation, refusal, challenge completion, claim, signing result, verification, publication, expiry and revocation as append-only events. Include immutable actor and database role, UTC time, request ID, reason, previous and new state, policy version, job and artifact digest. Never store authenticator responses, credentials or recovery material. Alert an independent monitoring destination for every use or failed attempt. Failure to record required evidence blocks the operation.
- Supply an independently controlled kill switch. Stop new claims, discard unaccepted signatures and prevent queued publication on disable. Preserve prior published history. Handle unsafe published versions through existing quarantine and revocation processes.
- Require fresh, isolated tests for malformed or stale authentication, account or handle substitution, third-party scope, concurrent claims, candidate drift, suspended eligibility, expiry, revocation during signing and publication, forged audit, role overlap and stale session replay. Rerun the ordinary signing suite unchanged with zero skips. Demonstrate that switching the pilot off leaves ordinary releases operational.
- Before any activation, obtain a substantive security review of the implementing revision, record the founder’s risk acceptance and expiry, complete staging rehearsal and restore checks, and verify alert delivery. No live activation, issuance or signature is authorized by this document.

## Current reference points

- [Online signing operations](greenfield-online-signing.md)
- [Issuer and runner policy](../../services/greenfield-api/migrations/186_publisher_signing_issuance.sql)
- [Existing founder approval boundary](../../services/greenfield-api/migrations/187_founder_signing_approval.sql)
