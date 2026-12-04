# Greenfield Federation Delivery — GF-D05-01

Authenticated two-node event delivery. A node takes a signed envelope from
its outbox (D03), binds the event payload to it, POSTs the frame to the
peer's inbox, and handles a signed acknowledgement — with proof the event
arrived exactly once, untampered, from an authenticated peer.

D05 is the missing half of D03: D03 proved signing, sequencing and
idempotent replay on one node and defined no peer-facing routes and no
transport binding. D05 is that transport. It is a proof on disposable
databases (D03-5 pattern): no production migration, no production peers,
no public flags, no secrets or signing keys in the repo.

## Scope

- Wire binding: HTTP POST of the canonical-JSON frame to the peer's
  `api_base_url` + `/v1/federation/inbox` (D05-1).
- Payload binding closing D03-OPEN-1 (D05-2).
- Inbox: durable receipt + `applyEnvelope` reuse (D03).
- Delivery engine: claims, POSTs, signed acks, retry with backoff (D05-5).
- Transport nonce replay prevention (D05-6).
- Quotas and rate limits before expensive work (D05-7).
- SSRF safeguards via `safeFetch` (D05-1).
- Peer authentication and trust gating via the D04 chain (D05-8).
- Dead letters (D05-11).
- Event types: exactly the D03 allowlist v1, `['notification.follow']` only.

Out of scope: relay (direct connections only, D05-10), directory runtime
service and Master key management (D06), account transfer/import (D09/M6),
mailbox/live-streaming federation, widening the eligibility allowlist.

## Decisions (proposed — D05's own)

- **D05-1 — Wire binding is HTTP POST.** The manifest carries an
  `api_base_url` and the existing SSRF module is HTTP-oriented. The frame
  is JSON: `{protocol_version, envelope, payload, payload_digest,
  payload_signature, transport_nonce}`. HTTPS on every peer connection;
  the only exception is a verified `local_proof` manifest (loopback http),
  enforced as an explicit code path in the peer POST adapter — never a
  hole in `safeFetch`. No redirects on peer delivery (`maxRedirects: 0`).
  Mutual TLS is NOT implemented in v1.0: peer authentication is the
  Ed25519 envelope/ack/payload signatures plus the D04 trust chain; mTLS
  is a named D06 follow-up. This is recorded, not assumed.
- **D05-2 — Payload binding (closes D03-OPEN-1, scope U2).** The envelope
  is NOT changed (its ten fields and the D01 vectors stay exactly as D03
  left them). The frame carries `payload_digest` (SHA-256 of the canonical
  payload JSON) and `payload_signature` (Ed25519 over canonical
  `{event_id, payload_digest}` by the origin NODE_IDENTITY key, same
  policy gate as envelope signing). The binding is computed at signing
  time — `FederationDeliveryStore.bindPayload()` runs in the same
  transaction as `signAndStore`, when the private key is present — and
  stored on the envelope row, so the delivery worker never holds a
  private key. The receiver recomputes the digest and verifies the
  signature before application; a tampered payload is
  `PAYLOAD_DIGEST_MISMATCH`, a tampered digest is
  `PAYLOAD_SIGNATURE_INVALID`. A future envelope version may fold
  `payload_digest` into the envelope fields (D06 decision).
- **D05-3 — No `issued_at` on the envelope (scope U3).** State-only key
  enforcement for v1.0 (ACTIVE / ROTATED-in-grace / REVOKED), as D03
  left it. D05 does not add the field unilaterally.
- **D05-4 — Node-key rotation mid-flight (scope U4).** The sender
  re-resolves the peer (directory + manifest) before each delivery batch,
  so a re-issued manifest is learned promptly. The old key verifies
  inside the 7-day grace window (D03's verifier already does this); the
  new key is learned via manifest re-issue + directory re-fetch; after
  the overlap, delivery is refused (`KEY_ROTATED_EXPIRED`). Delivery-side
  behaviour only — the rotation ceremony itself is D04/D06.
- **D05-5 — Acks, timeout, redelivery (scope U7).** Ack:
  `{protocol_version, event_id, receiver_node_id, received_at,
  status: 'received', transport_nonce, signature}` signed by the
  receiver's NODE_IDENTITY key over the canonical unsigned ack. The
  sender verifies the signature and the event/receiver/nonce binding.
  An ack is receipt only — the sender marks the envelope `acked`, never
  `applied`. Timeout 10s per attempt; at most 5 attempts; backoff 1s, 2s,
  4s, 8s, 16s. Terminal receiver rejections (bad signature/digest/payload,
  ineligible, expired, revoked) dead-letter immediately; transport
  failures, 5xx, quota/oversize refusals and nonce replays retry.
  `EVENT_REPLAY` is not a failure: the receiver already has the envelope,
  so the sender marks it acked.
- **D05-6 — Transport nonce (scope U8).** 128-bit random base64url per
  POST, sent as the `x-greenfield-nonce` header and the frame's
  `transport_nonce` field. The receiver records it durably in
  `federation_transport_nonces` (48h retention) and rejects reuse with
  `TRANSPORT_NONCE_REPLAY` before envelope verification. A replayed POST
  with a fresh nonce but the same envelope is still caught by
  envelope-level `EVENT_REPLAY`.
- **D05-7 — Quota numbers (scope U11, PROPOSED, not measured).** Sender:
  10 deliveries/second per peer, burst 20, max 4 concurrent per peer.
  Receiver: per-peer token bucket 10/s, burst 20, enforced before
  signature verification; frame bytes ≤ the peer's advertised
  `max_envelope_bytes` (default 1,048,576), enforced before the quota
  check. Receiver buckets are in-process in v1.0 (one bucket per peer
  node id); a durable multi-process quota store is D06 work.
- **D05-8 — Peer resolution (scope U13).** In v1.0 the directory is a
  signed document held by the Master operator (D04) and registration is
  out-of-band; the delivery engine takes the directory document, the
  peer manifests and the Master trust roots as injected inputs (a
  fixture in the proof, the D06 directory service in production).
  Resolution verifies the chain Master trust root → signed directory
  record → manifest digest → manifest (D04 §5 steps 1–8, 9, 10). Only a
  `certified` record with trust level `certified` opens writes; pending/
  unverified, suspended, revoked and retired peers are refused, as are
  records past their 24h expiry. The directory document envelope
  (`greenfield-directory-document/1.0`: records, issued_at, expires_at ≤
  24h, digest, signature) is D05's definition — D04 defines the record
  format and that the set is Master-signed, but no document envelope
  fields; D06 may formalise it. Manifest step 9 (hash chain) runs when
  the previous manifest is supplied; a non-null
  `previous_manifest_hash` with no previous manifest supplied rejects
  as `BROKEN_CHAIN` rather than assuming the chain intact. Destination
  routing: the engine reads the recipient principal from the payload's
  `target_principal_id`, resolves its home node through a verified
  discovery record (D04 §3), and delivers there. Per-type routing rules
  are M2/D10 work; the payload-carried recipient is D05's gap-fill,
  recorded here.
- **D05-9 — Revocation push (scope U9).** The v1.0 answer is the
  pull-based 24h bound (D04 §6): peers re-fetch the directory record
  before authority-changing events and refuse writes on an expired
  record; unreachable directory fails closed for writes. The push
  channel is deferred to D06 as a named follow-up. This is the decision,
  not a silent assumption.
- **D05-10 — Relay (scope U10).** Direct connections only;
  `relay_supported: false` in v1.0. Relay selection, attestation and
  rate limits stay open (EXT-003).
- **D05-11 — Dead letters (scope U12).** Sender-side, in
  `federation_dead_letters`: event_id, origin, aggregate, reason,
  detail, original frame bytes, attempts, created_at. Retention 30 days
  (rows older than that are pruned by `pruneDeadLetters()`; no cron in
  D05). The store is enumerable via `listDeadLetters()`. When an
  envelope is dead-lettered, later pending envelopes of the same
  aggregate are dead-lettered with `SEQUENCE_GAP_BLOCKED` — they can
  never apply past the gap. A receiver rejection stores nothing: a
  rejected frame causes no receiver state change (D01), and the sender
  dead-letters it.
- **D05-12 — Inbox shape (scope U6).** `federation_inbox_received`
  (durable receipt: received/applied/held) plus D03's
  `federation_inbox_applied` (the applied-set) plus
  `federation_transport_nonces`. Proof DDL in `sql/` (D03-5 pattern);
  when M2 adopts the tables they must be classified in the
  Decentralisation Atlas first.

## Acceptance criteria (scope §3, AC1–AC10)

Proved by the two-node integration test
(`services/greenfield-api/tests/gf-d05-delivery-proof.integration.test.ts`,
disposable databases, loopback proof nodes) and the package vectors
(`test/delivery-vectors.test.mjs`):

- **AC1 — Outage/retry.** Receiver killed mid-stream; sender queues;
  receiver restored; delivery completes exactly once, in order, no gap
  skipped.
- **AC2 — Replay and forgery rejected.** Replayed envelope → duplicate,
  never applied twice. Forged envelope (bad signature, tampered payload,
  wrong key purpose, revoked key, unknown origin key, expired envelope)
  → rejected with a machine-readable reason, never applied.
- **AC3 — SSRF denied.** Loopback/private delivery refused before any
  fetch (`safeFetch`/`assertSafeHttpsUrl` as the enforcement point),
  outside the local-proof exception.
- **AC4 — Payload binding.** Tampered payload detected before
  application (vector + in-transit tamper in the proof).
- **AC5 — Signed acks, honestly.** Ack signed, names event_id +
  receiver node; sender distinguishes `received` from `applied`.
- **AC6 — Quotas before expensive work.** Oversized envelope and
  flooding peer refused cheaply — proved by a bad-signature frame
  receiving `OVERSIZED`/`QUOTA_EXCEEDED` instead of `BAD_SIGNATURE`.
- **AC7 — Dead letters retained.** Repeatedly failing envelopes land in
  the dead-letter store with reason + original bytes; enumerable.
- **AC8 — Trust gating.** Unverified/suspended/revoked/retired peers
  refused; expired discovery refused for writes; a manifest failing any
  D04 step refuses delivery.
- **AC9 — Ordering across the wire.** Gap-held envelopes apply in order
  once the gap fills.
- **AC10 — Proof-only surface.** Disposable databases only; no production
  migration; no production peers; no public flags; no secrets.

## Layout

- `src/frame.ts` — delivery frame + payload binding (D05-2).
- `src/ack.ts` — signed acks (D05-5).
- `src/nonce.ts` — transport nonce generation (D05-6).
- `src/peer.ts` — manifest/directory/discovery verification + resolvePeer (D05-8).
- `src/quota.ts` — token bucket + quota numbers (D05-7).
- `src/retry.ts` — backoff schedule + terminal/retryable split (D05-5).
- `src/index.ts` — public exports.
- `sql/002_federation_delivery.sql` — proposed DDL for M2.
- `test/delivery-vectors.test.mjs` — unit + vector tests (`node --test`).

The database-backed engine, inbox store and two-node proof live in the
API: `services/greenfield-api/src/federation/delivery-store.ts`,
`inbox-store.ts`, `delivery-engine.ts`, `peer-post.ts`, and
`services/greenfield-api/tests/gf-d05-delivery-proof.integration.test.ts`
(vitest, skipped without `MODULA_TEST_DATABASE_URL` +
`MODULA_TEST_ADMIN_DATABASE_URL`). Nothing in production calls any of
it yet — M2 wires the inbox route and the delivery worker in.

## Running the tests

    pnpm --filter @modula/greenfield-federation-delivery build
    pnpm --filter @modula/greenfield-federation-delivery test

Package tests are `node --test` and are NOT run by CI (same as D02/D03
package tests). The vitest proof test runs in CI as part of the
migration-validation job's explicit list (with the zero-skip guard).
