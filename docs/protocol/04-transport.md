# 04 — Transport and peer security

Status: proposed design specification. This document defines the security
properties transport must provide. It does NOT define the wire binding
(HTTP, gRPC or other) — the binding is GF-D03-01 / GF-D05-01 work. A
transport that provides the envelope (03-envelope.md) without these
properties is non-conformant.

## Peer security (proposed, from V2)

- TLS on every peer connection, with peer authentication (mutual TLS or
  equivalent). Anonymous peer connections are rejected.
- Nonce / replay prevention on the transport layer, in addition to the
  envelope-level replay rejection (03-envelope.md).
- Key rotation and revocation: node keys rotate on a published schedule;
  revoked keys are rejected once revocation is published by the Master.
  Rotation must not break in-flight envelopes: receivers accept the
  previous key during a published overlap window and no longer.
- Quotas and rate limits per peer, enforced before any expensive work
  (signature verification, schema validation).
- SSRF safeguards: a node must never fetch a peer-supplied URL without
  allow-listing, scheme restriction and size/time limits.
- Retry with backoff; dead letters for envelopes that repeatedly fail
  validation or application. Dead letters are retained for audit, not
  silently dropped.
- Signed acknowledgements: a receiver acknowledges receipt with a signed
  ack naming the event_id and the receiver node. An ack is not proof of
  application, only of receipt.
- Schema and privacy validation before application: an envelope that
  fails the JSON Schema (schemas/) or the privacy boundary is rejected
  before any state change.

## Delivery semantics (proposed, from V2)

- Transactional outbox / inbox.
- At-least-once delivery; idempotent application keyed on event_id.
- Per-aggregate ordering (sequence_or_clock); gaps pause, never skip.
- Eventual consistency for replicated projections.
- One authoritative writer per mutable aggregate.
- Replay rejection.
- Canonical serialisation.
- Tombstones and reconciliation.

## What transport must never do

- Proxy private-classified payloads through the Master or any relay that
  can read them.
- Accept an envelope whose origin node key is unknown, revoked, or
  mismatched to the discovery record.
- Apply an event out of per-aggregate order, or apply the same event_id
  twice.
- Treat a transport-level ack as proof that the event was applied.

## Open questions

- Wire binding and framing (GF-D03-01 / GF-D05-01).
- Ack format and ack timeout / redelivery policy.
- Revocation push channel and maximum acceptable propagation delay.
- Relay selection, relay attestation, and relay rate limits.
