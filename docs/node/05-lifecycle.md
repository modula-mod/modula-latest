# 05 — Node Lifecycle

Status: proposed design specification. This document answers the three open
questions of EXT-001 (Node Lifecycle) and the revocation question of EXT-002
(Node Trust & Certification). Lifecycle transitions are directory
transitions: only the Master directory authority changes a node's status,
and every transition is recorded with a timestamp and a reason.

## Registration and certification (EXT-001 Q1)

The procedure, step by step, is 04-node-directory.md §2:

1. Operator runs the bootstrap CLI (node_id minted, keys generated on the
   node, manifest signed).
2. Operator submits the signed manifest to the Master directory
   (out-of-band in v1.0; D06 endpoint later).
3. Directory verifies the manifest (03-node-manifest.md §5, all ten steps).
4. Directory runs the proof-of-possession challenge (random nonce signed
   with the NODE_IDENTITY key).
5. Record created: status `pending`, trust `unverified`, short name held
   for 7 days.
6. Operator evidences the certification checklist
   (04-node-directory.md §5): operator identity, certified release, public
   TLS matching the manifest fingerprint, on-node key generation, backups +
   restore drill, abuse contact.
7. Directory sets status `certified`, trust `certified`, `certified_at`.

A `pending` registration that never completes certification lapses after
7 days: the record is removed and the short name released. A lapsed
registration is not a suspension and not a revocation — the node simply
never joined.

## Suspension and revocation (EXT-001 Q2, EXT-002 Q3)

**Who may suspend or revoke a node, and under what authority?**

Only the Master directory authority — in v1.0, the Master operator
(Modula, the first-party operator). No peer, no relay, and no node itself
can suspend or revoke another node. A node operator may REQUEST suspension
of its own node; the directory authority executes it. Suspension and
revocation are directory records, published in the signed record set.

**Grounds for suspension** (reversible; the node may be reinstated by the
directory authority once the cause is fixed):

- Operator request (maintenance, ownership handover in progress).
- Key compromise report that has not yet been confirmed (suspend first,
  investigate, then reinstate or revoke).
- Protocol violation: signing with a wrong-purpose key, replaying events,
  claiming an unimplemented capability, serving an expired manifest.
- Certification lapse: TLS certificate expired, release no longer
  certified, restore drill overdue (proposed: annual).

**Grounds for revocation** (permanent; never reversed):

- Confirmed NODE_IDENTITY key compromise (03-node-manifest.md §6: the
  trust anchor is untrusted, the node is decommissioned).
- Proven malicious operation: forging discovery records, minting
  signatures for another node, operating a second node under the same
  node_id.
- Operator request for permanent removal.

**Procedure.** Suspension: the directory sets status `suspended`,
`suspended_at`, `suspension_reason`, and stops serving the node's
records for new discovery (existing cached records expire within their
24h TTL). Revocation: the directory sets status `revoked`, `revoked_at`,
`revocation_reason`, publishes a signed revocation record, and the
NODE_IDENTITY key is distrusted by all peers once published. Propagation
is pull-based with the 24h bound (04-node-directory.md §6). A suspended
node is reinstated by the directory authority setting status back to
`certified` (or `pending` if re-certification is required) with a recorded
reason. A revoked node is never reinstated under the same node_id.

## Retirement and ownership change (EXT-001 Q3)

**What happens to resident accounts when a node retires or changes
ownership?**

- **Retirement is planned.** A retiring node must migrate its resident
  accounts out FIRST, using the account transfer (D09/M6), before the
  directory marks it `retired`. Retirement without migration strands
  accounts; the directory must refuse a retirement request while the node
  still holds authoritative accounts, unless the accounts are covered by
  an approved emergency plan (EXT-004).
- **The node_id is tombstoned.** On retirement the directory sets status
  `retired`, `retired_at`, and adds the node_id to the tombstone list. The
  ID is never reused, never re-registered, never re-issued.
- **The directory keeps serving the last-known record** with status
  `retired`, so peers fail closed: a request for a principal whose home
  node is retired gets an explicit "home node retired" answer, not a
  silent failure and not a redirect to an untrusted node. How a retired
  node's accounts are recovered is the emergency recovery procedure
  (EXT-004 / D09) — open, not designed here.
- **Ownership change.** The node_id survives an ownership change ONLY if
  the NODE_IDENTITY private key transfers with the node under an attested
  handover (the outgoing operator attests the transfer, the incoming
  operator re-certifies under the checklist). Otherwise the node retires
  and a new node_id is minted. The default is retirement: a key that does
  not transfer cleanly is a key that cannot be trusted, and the safe
  default is a fresh identity. The new operator re-registers as a new
  node; its accounts arrive by migration, not by inheriting the old
  node's authority.

## What D04 does NOT decide

- **Node economics (EXT-005):** hosting subscriptions, storage quotas,
  bandwidth limits, operator compensation. V2 notes compensation is future
  possible DIMON settlement with no guaranteed earnings. No pricing, quota
  or compensation rule is set here; a node that wants to charge operators
  or users does so outside the protocol until EXT-005 is decided.
- **Governance rollout (EXT-006/D13/D14):** how protocol upgrades roll out
  across independent operators, the minimum supported protocol version,
  and emergency network restrictions. GF-FED-1.0 is the only protocol
  version in v1.0; upgrade mechanics belong to D13/D14.
- **Master failure (EXT-004, first question):** V2 already answers it —
  local permitted operations continue under bounded cached trust. D04
  relies on that answer (discovery records carry the 24h bound) and adds
  nothing to it.
- **Emergency account recovery for a permanently lost node (EXT-004):**
  open. D04 defines the tombstone and the fail-closed directory behaviour;
  the recovery procedure itself is D09/M6 + EXT-004 work.

## D06 notes — retirement gate enforcement and quarantine (appended, D06; the D04 text above is unchanged)

**Retirement gate, enforced (U13 fallback).** No account-home ledger
exists anywhere in the repo, so the directory cannot check a retirement
request against its own ledger. The D06 gate is therefore: retirement is
refused unless the node attests zero authoritative accounts (a signed
attestation over canonical `{accounts, node_id}` by its ACTIVE
NODE_IDENTITY key, verified by the directory) AND the Master operator
confirms via an out-of-band check recorded in the retirement record
(confirmer, timestamp, and a note describing the check). Accounts still
held require an approved emergency plan — a Master-operator-signed
emergency-plan record, referenced by id in the retirement record. A
false empty attestation is a protocol violation leading to suspension.
The gate is a check, not a checkbox: the attestation signature is
verified, the count is checked, the plan reference and the operator
confirmation are recorded.

**Quarantine (U6).** Quarantine is a directory status alongside
`suspended` (04-node-directory.md §5 permits table, §7): Master
authority only, manual, reason + actor recorded; no automatic
quarantine in v1.0. A quarantined peer's envelopes are HELD (separate
hold state in the receiver's inbox, NOT dead-lettered); its discovery
records are not accepted; it cannot certify, register a new manifest,
or have delegations accepted while quarantined; its records are not
served at all. Exit is by Master lift with reason + actor, and lift
always returns the node to `pending` — reinstatement requires
re-certification. Suspended, by contrast, is trust paused pending
re-verification: the last-known record is still returned by direct
fetch as an explicit answer, and reinstatement to `certified` without
re-registration is possible.
