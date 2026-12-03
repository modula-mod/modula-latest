# 07 — Conformance

Status: proposed design specification. A node claims GF-FED-1.0
conformance only when it satisfies every MUST below and passes the
reference vectors. Conformance is self-assessed in v1.0; certification
is EXT-070.

## MUST

- Implement the envelope exactly as 03-envelope.md: all ten fields,
  canonical JSON via the historical canonicaliser, SHA-256 digest,
  Ed25519 signature, expiry enforcement, privacy classification using
  the GreenfieldRecordVisibility vocabulary.
- Verify every inbound envelope with all eight verification steps in
  03-envelope.md, in order. No step may be skipped for trusted peers.
- Provide the peer security properties in 04-transport.md (TLS with
  peer authentication, replay prevention, quotas, SSRF safeguards,
  dead letters, signed acknowledgements, schema and privacy validation
  before application).
- Implement the delivery semantics in 04-transport.md (transactional
  outbox/inbox, at-least-once with idempotent application, per-aggregate
  ordering, one authoritative writer, replay rejection, tombstones).
- Resolve home nodes via signed Master discovery records
  (02-node-discovery.md). Never infer the home node from an address,
  a handle, or a cached record past expiry.
- Never proxy normal traffic through the Master; never publish
  private-classified data to public streams.
- Keep node keys, identity-delegation keys, publisher release keys and
  settlement keys separate.
- For migration: follow the transfer contract, state machine, steps,
  failure policy and exclusions in 05-transfer-contract.md exactly.
  Never transfer licences, installation instances, mailbox credentials,
  passwords, keys, tokens or certificate records.

## SHOULD

- Re-check revocation state before accepting authority-changing events.
- Publish node capability advertisements in discovery records.
- Retain dead letters and audit logs for federation events.

## Acceptance (from V2, proposed)

- At least two independently deployed nodes with separate keys,
  databases and network boundaries.
- Reject forged, duplicated, revoked or unauthorised traffic.
- Survive partitions and Master outage for permitted local functions.
- Converge after restart and reconcile tombstones.
- Demonstrate safe identity handoff without dual writers.
- For migration: the minimum acceptance list in
  05-transfer-contract.md, including recovery drills and no split-brain
  writes at any failure boundary.

## Conformance evidence

- Reference vectors: docs/protocol/vectors/d01-vectors.json, verified by
  packages/greenfield-protocol/scripts/verify-d01-vectors.mjs
  (test:vectors:d01). A conformant implementation must reproduce the
  canonical JSON, digest and signature verification for every vector,
  including detecting the expired and tampered vectors.
- The existing hashing vectors (packages/greenfield-protocol,
  test:vectors) continue to pass unchanged; this spec adds vectors, it
  does not alter the canonicaliser or the hash function.

## Out of scope for GF-FED-1.0

Wire binding, node enrollment/certification, portable identity format,
delegation, mailbox/phone mechanics, DIMON, module marketplace
economics, and the migration engine implementation. Each has its own
mission or extension (see README.md).
