# 05 — Transfer contract and cutover

Status: proposed design specification (from MODULA_MASTER_ARCHITECTURE_V2
migration workflow and proposed transfer contract). The contract and the
state machine are the design the migration engine must follow. The engine
itself is not built by this spec.

## Transfer contract

One contract per migration. Fields (all required unless stated). The five ref fields (checkpoint_ref, receipt_ref, mailbox_plan_ref, module_reinstall_result_ref, mailbox_result_ref) are required but nullable: they must be present and are null until the referenced artifact exists.

| Field | Type | Notes |
|---|---|---|
| migration_id | string | Unique per migration (UUIDv7 proposed). |
| principal_id | string | Portable identity of the migrating user (format: GF-D02-01). |
| source_node_id | string | Home node before the move. |
| destination_node_id | string | Home node after the move. |
| authority_epoch | integer | The epoch the cutover will switch to. Must be greater than the source's current epoch. |
| protocol_version | string | Exactly gf-fed-1.0 in this version. |
| selected_domains | array of strings | Domain identifiers included in the transfer (see portability matrix). |
| excluded_domains | array of strings | Domain identifiers explicitly excluded. |
| manifest_digest | string | SHA-256 (hex, or sha256: prefixed hex) of the snapshot manifest. |
| consent_proof_ref | string | Reference to the signed consent proof (step 3). The proof itself is not part of the contract. |
| state | string | One of the cutover states below. |
| checkpoint_ref | string or null | Source checkpoint retained for recovery. |
| receipt_ref | string or null | Signed receipt issued at activation (step 10). |
| created_at | string | ISO 8601 timestamp. |
| updated_at | string | ISO 8601 timestamp. |
| module_reinstall_candidates | array | Catalogue identifiers and compatible version preferences. Informational only — no licence objects. Licences are never transferred. |
| eligible_module_data_manifest_refs | array | Explicitly authorised data manifest references. No installation or licence state. |
| mailbox_plan_ref | string or null | Separately approved mailbox plan, if supported. |
| module_reinstall_result_ref | string or null | Destination installation and import outcomes. |
| mailbox_result_ref | string or null | Explicitly verified mailbox outcome, or a recorded unsupported state. |

Canonical form for the contract digest: the historical sorted-key
canonicaliser (canonical-json.ts), SHA-256 hex. The contract itself is
signed as part of the transfer plan (step 3); the digest alone is not a
signature. Reference vector: transfer-contract-minimal
(digest dac2084d900b99ad9b8a173dfc23619b08dd49daa3ec136b36b6ac15f9c4cb87).

## Cutover state machine (proposed)

Happy-path states, in order:

    DRAFT -> PREFLIGHTING -> READY -> APPROVED -> SNAPSHOTTING ->
    TRANSFERRING -> IMPORTING -> REPLAYING_DELTA -> VERIFYING ->
    FENCING_SOURCE -> SWITCHING_AUTHORITY -> FINALISING -> COMPLETED

Exception states (phase-aware, server enforced):

    PAUSED, FAILED, ROLLING_BACK, ROLLED_BACK, MANUAL_RECOVERY_REQUIRED

Rules:

- Transitions follow the happy path only, except into exception states
  as the engine defines per phase. There is no silent jump forward.
- After FENCING_SOURCE, the source writer is fenced by authority epoch;
  no further source writes are accepted for the migrating aggregates.
- The authority switch (SWITCHING_AUTHORITY) is an atomic or equivalent
  strongly consistent handoff (compare-and-swap on the authority epoch
  or equivalent serialisation). A stale writer is rejected.
- After COMPLETED, the destination is authoritative. The source must not
  be reactivated without an independently authorised reverse handoff
  (EXT-017).

## Steps (proposed, 11)

1. Discover and verify destination node / operator / trust / capabilities.
2. Preflight compatibility, quotas, residency, eligible scope, handle
   conflict, backup and recovery. Inventory modules for fresh install
   and disclose non-transferable licences; assess mailbox compatibility
   without assuming portability.
3. Present signed transfer plan, risk, downtime and exclusions; fresh
   user authentication and consent.
4. Create consistent encrypted snapshot and manifest; retain source
   checkpoint. Exclude licences, existing installation instances and
   mailbox credentials.
5. Authenticated resumable transfer with checksummed chunks and durable
   progress.
6. Import into isolated destination staging; verify manifests,
   signatures, counts, schema and permissions. Keep eligible module
   data isolated until the corresponding fresh installation and schema
   checks succeed.
7. Replay post-snapshot deltas idempotently and reconcile.
8. Fence source writer using an authority epoch; perform final delta
   verification after fencing.
9. Switch authority through a verified atomic or equivalent strongly
   consistent handoff; reject stale writer.
10. Activate destination, reauthenticate, install selected compatible
    modules fresh using destination licensing and permissions, import
    approved compatible module data, verify supported mailbox access
    and routing if implemented, and issue a signed receipt; record
    skipped and pending actions separately.
11. Finalise source retention / deletion only under policy and recovery
    rules.

## Failure policy (proposed)

- Before cutover: source stays authoritative, destination staging
  remains inactive; retry or discard safely.
- After fencing but before switch: recovery must prove which authority
  epoch is valid before reopening writes.
- After cutover: do not simply reactivate the stale source; recover
  forward or perform an independently authorised reverse handoff.
- If authority is ambiguous, stop mutable writes and require
  reconciliation / manual recovery.

## Engine requirements (proposed)

Idempotency keys; durable jobs, signed receipts and progress from the
server; encrypted snapshot and authenticated transport; explicit consent
bound to plan and destination; source fencing and final delta replay;
authority compare-and-swap or equivalent serialisation; crash-resume and
replay tests; audit, retention and recoverability.

## Minimum acceptance (proposed)

- Two actual independent nodes, not mocked instances.
- No identity takeover or unauthorised transfer.
- No split-brain writes at any failure boundary.
- Verified hashes, counts, ownership and eligible module state.
- Recovery drills before, during and after the authority switch.
- UI disabled until authoritative feature readiness.
- No source licence, licence grant or installation instance is imported
  or treated as valid on the destination.
- All destination modules use fresh installation identifiers and
  independently evaluated destination licensing and permissions.
- Mailbox is explicitly accounted for; no silent loss, credential
  transfer, or unsupported routing / portability promise.

## Exclusions (normative)

The following are NEVER transferred, in any form:

- Module licences and licence grants.
- Existing installation instances (destination installations are fresh,
  with fresh identifiers).
- Mailbox credentials.
- Passwords, keys, tokens, payment credentials, wallet secrets, OAuth
  tokens, private messaging keys (never auto-transferred; reauthorise
  after the move).
- Certificate records (no established certificate system — EXT-041;
  see the Genesis certificate conflict recorded in the migration
  report §9.7, which is unresolved and must be decided before any
  certificate handling is specified).
