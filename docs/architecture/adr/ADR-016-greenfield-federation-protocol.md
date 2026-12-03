# ADR-016: Greenfield Federation Protocol (GF-FED-1.0)

Date: 2026-12-03
Status: Proposed
Mission: GF-D01-01 (docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md §16)
Spec: docs/protocol/ (GF-FED-1.0)

## Context

GreenField runs today as a single node (local protocol v0.1:
canonical JSON, SHA-256 hashing with published vectors, record and
event envelopes, checkpoints, repository export). The federation
programme (V2 architecture document, v2026.12.03.2) requires
independent nodes to exchange signed events and perform account
migration, with no shared database, no shared signing key, and no
central proxy for normal traffic. Until now there was no versioned
protocol contract: the envelope fields, signature algorithm, cutover
state machine and transfer contract existed only as proposed text in
the V2 document.

## Decision

Adopt GF-FED-1.0 (docs/protocol/) as the design basis for federation:

- The federation event envelope has ten fields (protocol_version,
  event_id, origin_node_id, principal_id, aggregate_id,
  sequence_or_clock, digest, signature, expiry,
  privacy_classification), canonicalised with the existing historical
  sorted-key canonicaliser (canonical-json.ts), digested with SHA-256,
  and signed with Ed25519 (proposed) over the canonical bytes.
- The transfer contract has twenty fields and the cutover is a
  13-state machine with five exception states, eleven steps, a
  failure policy and minimum acceptance criteria
  (docs/protocol/05-transfer-contract.md).
- The Master is a logical control plane (registry, trust roots, signed
  discovery, authority directory, migration coordination, emergency
  revocation). It never holds private child data, never proxies normal
  traffic, and never shares one database or signing key across nodes.
- Node keys, identity-delegation keys, publisher release keys and
  settlement keys are separate key types.
- Reference vectors in docs/protocol/vectors/d01-vectors.json are the
  conformance evidence. They verify against the real
  canonical-json.ts implementation
  (packages/greenfield-protocol/scripts/verify-d01-vectors.mjs,
  test:vectors:d01).

## Consequences

- No runtime change. No routes, no migrations, no flags, no /v1 wire
  change. Existing hashing vectors (test:vectors) pass unchanged.
- GF-D02-01 (portable identity) must define the principal_id format
  and the signed home-node delegation schema this spec references but
  does not define.
- GF-D04-01 must define node enrollment, node_id format, trust
  certification and the discovery record shape.
- GF-D03-01 / GF-D05-01 must define the wire binding and authenticated
  two-node delivery.
- The migration engine must follow the contract and state machine
  exactly; it is not built by this decision.
- Mailbox routing mechanics and phone number allocation remain open
  decisions; the founder decision FD-003 (2026-12-03) that
  @modula.digital addresses and future Modula phone numbers are
  independent of home node is a constraint on those designs, not a
  mechanism.

## Alternatives considered

- Reusing the strict NFC / code-point canonicaliser
  (canonicalMutationJsonStringify) for federation envelopes: rejected
  for v1.0. It exists for mutation payloads and must stay separate so
  existing signed artifacts do not silently change representation.
  One canonical form per object type.
- Signing the digest bytes instead of the canonical bytes: rejected.
  Signing the canonical bytes keeps digest and signature independently
  verifiable from the same input.
- Defining the principal format here: rejected. It is GF-D02-01's
  scope and must reconcile with ADR-007 (no custom DID).

## Links

- docs/protocol/README.md and 01-overview.md through 07-conformance.md
- docs/protocol/schemas/ (envelope + transfer contract JSON Schemas)
- docs/protocol/vectors/d01-vectors.json
- MODULA_MASTER_ARCHITECTURE_V2, protocol + migration sections
- Migration report ~/workspace/migration/REPORT.md §§8–9
- ADR-007 (sovereign identity), ADR-015 (runtime platform)
