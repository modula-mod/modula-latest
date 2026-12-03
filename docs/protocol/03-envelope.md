# 03 — Federation event envelope

Status: proposed design specification. The envelope is the only signed
object peers exchange in v1.0. The existing single-node record and event
envelopes (packages/greenfield-protocol) are unchanged by this spec.

## Fields

All ten fields are required unless stated. Field order in transit is
irrelevant: canonicalisation (below) defines the signed bytes.

| Field | Type | Notes |
|---|---|---|
| protocol_version | string | Exactly gf-fed-1.0 in this version. |
| event_id | string | UUIDv7, unique per event (ADR-007 identifier style). |
| origin_node_id | string | Node that created the event. Opaque in v1.0; format decided by GF-D04-01. |
| principal_id | string | Portable identity of the acting user. Format decided by GF-D02-01; must not be assumed to equal any node-local account_id. |
| aggregate_id | string | The mutable aggregate this event belongs to (UUIDv7 proposed). One authoritative writer per aggregate. |
| sequence_or_clock | integer | Per-aggregate monotonic sequence, starting at 1. A peer must reject an event whose sequence is not the next expected value for that aggregate (replay / gap detection). Hybrid logical clocks are an open question for a later version. |
| digest | string | Lowercase hex SHA-256 of the canonical JSON of the envelope with signature omitted (see below). |
| signature | string | Base64 Ed25519 signature over the UTF-8 bytes of the same canonical JSON (see below). |
| expiry | string | ISO 8601 timestamp. An envelope past expiry must be rejected, even if its signature verifies. |
| privacy_classification | string | One of public, followers, teams, private, system — the GreenfieldRecordVisibility vocabulary (packages/greenfield-protocol/src/visibility.ts). private and system envelopes must never enter public federation streams (see mustExcludeFromPublicStreams). Private migration traffic uses separately authorised channels, never public federation events. |

## Canonicalisation

- Canonical form is the historical sorted-key canonicaliser in
  packages/greenfield-protocol/src/canonical-json.ts
  (canonicalJsonStringify): object keys sorted (UTF-16 code-unit order,
  as implemented), no insignificant whitespace, arrays preserve order.
- The strict NFC / code-point canonicaliser
  (canonicalMutationJsonStringify) is NOT used for federation envelopes
  in v1.0. It exists for mutation payloads and must stay separate so
  existing signed artifacts do not silently change representation.
  One canonical form per object type: federation envelopes use the
  historical canonicaliser, nothing else.
- Numbers follow JSON.stringify behaviour on the sorted structure.
  Envelopes must not contain undefined, bigint, function, symbol, Date
  or cyclic values.

## Digest

    digest = SHA-256 hex of canonicalJson(envelope without digest and signature)

The digest covers the eight fields other than digest and signature.

## Signature

- Algorithm (proposed): Ed25519.
- Signed bytes: the UTF-8 bytes of the same canonical JSON used for
  the digest (envelope without digest and signature).
- Encoding: base64, standard alphabet with padding.
- Verification: recompute the canonical JSON, recompute the digest and
  compare, then verify the Ed25519 signature against the origin node's
  published public key. All three checks must pass; a digest match with
  a signature failure is a rejection, not a warning.

## Event semantics (from V2, proposed)

- Transactional outbox / inbox: a node emits from a durable outbox and
  applies to a durable inbox.
- At-least-once delivery with idempotent application: receivers dedupe
  on event_id and apply each event at most once.
- Per-aggregate ordering: events for one aggregate apply in
  sequence_or_clock order; gaps pause application, they are not skipped.
- Eventual consistency for replicated projections; one authoritative
  writer per mutable aggregate.
- Replay rejection: an event_id or sequence already applied is rejected.
- Canonical serialisation (this document).
- Tombstones and reconciliation: deletes are tombstone events, not
  silent row removal; divergent replicas reconcile from tombstones.

## Worked example (reference vector envelope-minimal)

Unsigned envelope (field order as written is irrelevant):

    {
      "protocol_version": "gf-fed-1.0",
      "event_id": "0196a1b2-0000-7000-8000-000000000001",
      "origin_node_id": "test-node-a",
      "principal_id": "principal-test-0001",
      "aggregate_id": "0196a1b2-0000-7000-8000-000000000002",
      "sequence_or_clock": 1,
      "expiry": "2030-01-01T00:00:00.000Z",
      "privacy_classification": "public"
    }

Canonical JSON (sorted keys, no whitespace):

    {"aggregate_id":"0196a1b2-0000-7000-8000-000000000002","event_id":"0196a1b2-0000-7000-8000-000000000001","expiry":"2030-01-01T00:00:00.000Z","origin_node_id":"test-node-a","principal_id":"principal-test-0001","privacy_classification":"public","protocol_version":"gf-fed-1.0","sequence_or_clock":1}

SHA-256 digest:

    f2ecdb9786d66ac3f399c913b2d3c1dc700ecf6b3706c4578939c13b8969cadd

Ed25519 signature (base64, TEST-ONLY key — see vectors/README.md):

    gBMzKDSOXtTLBAeDiWix60tvYLw0LB4FNFOWSHYpTSHjBTgMi8U059g51yT825skoCMNcBDDCY3oor80a9P/Cg==

Test public key (SPKI PEM, fingerprint SHA-256 of PEM
a2150ff967edacc23d25e4c2e83b532154e2fa1c18bc8c5f769eefa98aa5b626):

    -----BEGIN PUBLIC KEY-----
    MCowBQYDK2VwAyEAfngUHR21ycLWvlW1fTO8qm0q/yom4agew5cQqP+5b1c=
    -----END PUBLIC KEY-----

The same envelope with keys inserted in a different order produces
byte-identical canonical JSON, digest and signature (reference vector
envelope-key-order). A private-classified envelope (envelope-private)
verifies identically and must be excluded from public streams. An
expired envelope (envelope-expired) verifies cryptographically but must
be rejected on expiry. A tampered envelope (envelope-tampered) fails
digest and signature verification.

## Verification steps (normative)

1. Reject if protocol_version is not a version the receiver supports.
2. Reject if any required field is missing or mistyped (see schema).
3. Recompute canonical JSON; reject on mismatch with the recorded form
   (receivers recompute — they do not trust a transmitted canonical form).
4. Recompute the digest; reject on mismatch.
5. Verify the Ed25519 signature against the origin node's published key;
   reject on failure.
6. Reject if expiry is in the past.
7. Reject if sequence_or_clock is not the next expected value for the
   aggregate, or if event_id was already applied.
8. Reject if privacy_classification is private or system and the
   channel is a public federation stream.
