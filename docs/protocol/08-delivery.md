# 08 — Authenticated Two-Node Delivery (Wire Binding)

Status: proposed design specification (GF-D05-01). This document defines
the wire binding that 04-transport.md deferred: how a signed envelope
moves from one node's outbox to another node's inbox, with proof it
arrived, exactly once, untampered, from an authenticated peer.

Implementation: `packages/greenfield-federation-delivery/` (frame, ack,
nonce, peer resolution, quotas, retry) and
`services/greenfield-api/src/federation/` (inbox store, delivery store,
delivery engine, peer POST adapter). Proof:
`services/greenfield-api/tests/gf-d05-delivery-proof.integration.test.ts`.

## Wire binding

- Transport: HTTP POST, JSON body, to `{api_base_url}/v1/federation/inbox`.
- TLS on every peer connection. HTTPS is required; the only exception is
  a verified `local_proof` manifest (loopback `http://127.0.0.1:<port>`),
  which is an explicit code path in the peer POST adapter — never a hole
  in `safeFetch`. No redirects on peer delivery.
- Peer authentication in v1.0 is Ed25519 signatures (envelope, payload
  binding, ack) plus the D04 trust chain (Master trust root → signed
  directory record → manifest). Mutual TLS is a named D06 follow-up, not
  silently assumed.
- A 200 response carries exactly one JSON value: the signed ack. A
  rejection carries `{reason, detail}` with an HTTP status (400 malformed
  / verification failure, 413 oversized, 429 quota exceeded).

## Delivery frame

    {
      "protocol_version": "gf-fed-1.0",
      "envelope": { ... ten D01 fields ... },
      "payload": { ... outbox event payload ... },
      "payload_digest": "<sha256 hex of canonicalJson(payload)>",
      "payload_signature": "<base64 Ed25519 over canonicalJson({event_id, payload_digest})>",
      "transport_nonce": "<128-bit random base64url>"
    }

The envelope is unchanged (D03-OPEN-1 is closed WITHOUT an envelope
change): the frame binds the payload with a detached digest + signature
by the origin NODE_IDENTITY key, computed at signing time and stored on
the envelope row, so the delivery worker never holds a private key.

## Acknowledgement

    {
      "protocol_version": "gf-fed-1.0",
      "event_id": "<uuidv7>",
      "receiver_node_id": "gf-node:<uuidv7>",
      "received_at": "<ISO 8601>",
      "status": "received",
      "transport_nonce": "<the POST's nonce>",
      "signature": "<base64 Ed25519 by the receiver NODE_IDENTITY key>"
    }

An ack is proof of RECEIPT only, never proof of application. The sender
verifies the signature and the event/receiver/nonce binding before
marking the envelope `acked`.

## Transport nonce

128-bit random base64url, fresh per POST, carried as the
`x-greenfield-nonce` header and the frame's `transport_nonce` field.
The receiver records it durably (48h retention) and rejects reuse with
`TRANSPORT_NONCE_REPLAY` before envelope verification. Envelope-level
`EVENT_REPLAY` remains the second layer.

## Receiver pipeline (order is normative)

1. Frame size ≤ the peer's advertised `max_envelope_bytes` (default
   1,048,576) → else `OVERSIZED` (413).
2. Per-peer token bucket (10/s, burst 20) → else `QUOTA_EXCEEDED` (429).
3. Transport nonce recorded; reuse → `TRANSPORT_NONCE_REPLAY` (400).
4. Payload binding (digest recompute, signature verify) → else
   `PAYLOAD_DIGEST_MISMATCH` / `PAYLOAD_SIGNATURE_INVALID` (400).
5. Envelope verification + idempotent application (D03 `applyEnvelope`:
   applied / duplicate / held / rejected).
6. Durable receipt (`federation_inbox_received`), then the signed ack.

A rejected frame causes no receiver state change. A held envelope is
re-offered in sequence order once its gap fills.

## Delivery engine

- Claims the lowest-sequence pending envelope per aggregate (order is
  preserved end to end); the claim is atomic.
- Resolves the destination per batch: payload `target_principal_id` →
  verified discovery record → directory record → manifest (D04 chain).
  Only a `certified` record with trust level `certified` opens writes.
- Ack timeout 10s; at most 5 attempts; backoff 1s, 2s, 4s, 8s, 16s
  (proposed numbers, not measured — same caveat as the quotas).
- Terminal receiver rejections (bad signature/digest/payload, ineligible,
  expired, revoked) dead-letter immediately. Transport failures, 5xx,
  quota/oversize refusals and nonce replays retry. `EVENT_REPLAY` marks
  the envelope acked.
- Dead letters (`federation_dead_letters`, 30-day retention) hold the
  reason, detail and original frame bytes. When an envelope is
  dead-lettered, later pending envelopes of the same aggregate are
  dead-lettered with `SEQUENCE_GAP_BLOCKED` — they can never apply past
  the gap.

## Revocation (D05-9)

v1.0 is pull-based with the 24h bound (D04 §6): peers re-fetch the
directory record before authority-changing events and refuse writes on
an expired record; an unreachable directory fails closed for writes.
The push channel is deferred to D06 as a named follow-up.

## Open questions (carried forward)

- mTLS for peer connections (D06).
- Durable multi-process quota store (D06; v1.0 buckets are in-process).
- Directory document envelope formalisation (D06; D05 defines
  `greenfield-directory-document/1.0` provisionally).
- Per-type destination routing rules (M2/D10; D05 routes on the
  payload's `target_principal_id`).
- Folding `payload_digest` into the envelope fields (envelope v1.1, D06).
