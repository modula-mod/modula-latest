# 01 — Overview

## Purpose

Define the versioned protocol by which independent GreenField nodes
exchange signed events and perform account migration, so that multiple
operators can interoperate without a shared database, a shared signing key,
or a central proxy for normal traffic.

## Status

Proposed design specification. Nothing in this spec is runtime behaviour:
no routes, no migrations, no flags, no /v1 wire change. Implementations
that claim conformance must satisfy 07-conformance.md; the acceptance bar
is two independently deployed nodes (see 07-conformance.md).

## Scope

- Node identity and home-node resolution (02-node-discovery.md).
- The federation event envelope: fields, canonical JSON, digest,
  signature, expiry, privacy classification (03-envelope.md).
- Peer security properties and delivery semantics (04-transport.md).
- The transfer contract and the cutover state machine for account
  migration (05-transfer-contract.md).
- Security review notes and conformance criteria (06, 07).

## Non-goals

- Portable identity format and delegation schema — GF-D02-01.
- Node enrollment, certification, bootstrap — GF-D04-01.
- Wire binding, authenticated two-node delivery — GF-D03-01 / GF-D05-01.
- The migration engine itself (jobs, staging, import, fencing) — the
  engine must follow 05-transfer-contract.md; it is not built here.
- Mailbox provisioning/routing mechanics, phone numbers, DIMON.

## Terminology

| Term | Meaning |
|---|---|
| Node | A GreenField service instance run by an operator, with its own data store, API, workers, keys and backups. |
| Home node | The node holding the authoritative records for an account. |
| Master | The logical network control plane: node registry, trust roots / key rotation, signed discovery, home-node authority directory, migration coordination / receipts, emergency revocation. The Master must NOT hold private child data, proxy normal traffic, or share one database / signing key across nodes. Local functions continue under bounded cached trust during a Master outage. |
| Child | An independent data-plane runtime (own Postgres, storage, API, workers, keys, backups). |
| Principal | The portable identity of a user, identified by principal_id. Distinct from the node-local account_id, which may differ after relocation (GF-D02-01 defines the format). |
| Aggregate | A mutable entity with one authoritative writer (for example a profile, a record collection, a migration). Events are ordered per aggregate. |
| Authority epoch | A monotonically increasing integer bound to a home-node authority. Fencing and the authority switch are decided by comparing epochs; a stale writer is rejected. |
| Envelope | The signed wrapper around a federation event (03-envelope.md). |
| Transfer contract | The signed plan for one account migration (05-transfer-contract.md). |
| MX stages | MX-00 Explain, MX-01 Observe, MX-02 Testnet, MX-03 Limited rollout, MX-04 General support. This spec supports MX-01 and the design of MX-02; it does not enable any stage by itself. |

## Existing foundations (established, in the repo)

- Local protocol v0.1 (packages/greenfield-protocol, GREENFIELD_PROTOCOL_VERSION = 0.1):
  canonical JSON, SHA-256 hashing with published vectors, record and
  event envelopes, checkpoints, repository export.
- Signed module infrastructure and the signed-event outbox.
- ADR-007 sovereign identity: UUIDv7 account IDs, no custom DID,
  Greenfield owns handles.
- Account data export (modula.account-export.v1, on-demand JSON).
  There is no import endpoint yet; export alone is not migration.

## Not established (do not treat as fact)

- Independent node enrollment and trust.
- Portable global identity across nodes (GF-D02-01).
- Verified home-node routing.
- Authenticated multi-operator transport and convergence.
- End-to-end migration / cutover (designed here as a proposed state
  machine; not implemented, not tested on two nodes).

## Versioning

- This spec is versioned as gf-fed-1.0. The envelope field
  protocol_version carries exactly that string.
- Breaking changes (field removal, canonicalisation change, signature
  algorithm change) require a new major version and a new
  protocol_version value. Additive optional fields are minor.
- The local protocol version (0.1) is a different namespace: it versions
  the single-node record/event envelopes, not federation.
