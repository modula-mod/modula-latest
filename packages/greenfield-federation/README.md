# Greenfield Federation Outbox — GF-D03-01

Signed federation outbox proof. A node takes a committed `outbox_events`
row and produces a GF-FED-1.0 federation envelope (`docs/protocol/03-envelope.md`)
that a second node can verify using only the D01 envelope and the D02 key
directory — no shared database, no shared secret.

## Scope

D03 proves the mechanism. It is NOT two-node delivery (D05), NOT the second
node itself (D04), NOT the account transfer (D09/M6), and NOT import (M6).
It defines no peer-facing routes and no transport binding (HTTP/gRPC is
D05's work; the envelope as canonical JSON *is* the wire object).

## Acceptance criteria (defined by D03 — none existed in any source)

- **AC1 — Atomic commit.** A signed envelope exists if and only if its
  outbox row is committed. A rolled-back transaction leaves neither row.
  (Proved by `services/greenfield-api/tests/gf-d03-outbox-proof.integration.test.ts`
  on a disposable database.)
- **AC2 — Canonical signature.** Every signed envelope's digest and signature
  recompute exactly per D01 (historical canonicaliser, SHA-256, Ed25519).
  The D01 reference vectors verify: `envelope-minimal` valid,
  `envelope-tampered` rejected, `envelope-expired` rejected.
- **AC3 — Sequence.** Per-aggregate sequence starts at 1 and increments by
  1, allocated atomically; concurrent signing for one aggregate never
  duplicates a sequence number.
- **AC4 — Idempotent replay.** Applying the same envelope twice applies
  once. A sequence gap pauses application (held, never skipped); after the
  gap fills, held envelopes apply in order.
- **AC5 — Fail-closed verification.** All eight D01 verification steps run
  in order; every failure returns a reason code. Unsigned, unverifiable,
  expired, wrong-purpose, or revoked-key envelopes are rejected and never
  applied. No partial acceptance.
- **AC6 — Key rotation.** In-flight unsigned events sign with the new ACTIVE
  key after rotation. Envelopes signed with the rotated key verify inside
  the 7-day grace window. A revoked key verifies nothing.
- **AC7 — Eligibility.** Only allowlisted event types with public/followers
  privacy are signed. Internal types and private/system privacy are refused
  at signing time.

## Decisions (proposed — D03's own)

- **D03-1 — Signing key is NODE_IDENTITY.** The envelope is a node
  statement, signed by the origin node itself; the `principal_id` inside is
  the acting user, but the signature is the node's. D02's purpose table had
  no envelope-signing flag, so D03 extends it:
  `maySignFederationEnvelopes: true` for NODE_IDENTITY only, enforced by
  `keyMaySignFederationEnvelope` in `packages/greenfield-identity`. Purpose
  is checked BEFORE the signature, exactly as D02 requires.
- **D03-2 — Envelope TTL is 24h** (proposed; mirrors the D02 delegation
  maximum TTL). Expiry is enforced at verification even when the signature
  is valid.
- **D03-3 — Rotation grace for envelopes is 7 days**, the same window as
  D02's delegation grace. ROTATED keys verify inside the window; REVOKED
  keys verify nothing. Note: D02's revocation record cannot revoke the
  NODE_IDENTITY key itself — node decommissioning is a D04/D06 concern.
  D03's verifier still rejects a REVOKED node key defensively.
- **D03-4 — Eligibility allowlist v1 is `['notification.follow']` only.**
  It is the only existing outbox type that maps to a D10 federated object
  (follows). Privacy gate: public/followers only; `teams` is refused at
  signing (its cross-node access rules belong to D08). The allowlist is
  data D05/D10 extend; the mechanism is type-agnostic.
- **D03-5 — No production migration in D03.** The proof ships the proposed
  DDL (`sql/001_federation_outbox_envelopes.sql`) and runs it on the
  disposable database; M2 adopts it as the production migration. Rationale:
  D03 is explicitly a proof on a disposable database, and migration
  numbering is currently contested across concurrent PRs.
- **D03-6 — Sequence allocation** uses a `federation_outbox_sequences`
  table (one row per aggregate, `next_sequence`), locked with an upsert
  inside the signing transaction. Gapless per aggregate, no duplicates
  under concurrency.
- **D03-7 — `origin_node_id` is opaque in v1.0** (D01/D04 decision). The
  proof uses test node ids (`gf-node:<uuidv7>` per D02). The key directory
  is the trust input to verification.
- **D03-8 — Reason codes** mirror D02's style (one union, fail-closed,
  no "valid with warnings").

## What D03 found (open points, not blockers)

- **D03-OPEN-1 — The D01 envelope does not cover the event payload.**
  The digest covers the ten envelope fields; the outbox row's `payload`
  JSONB is not among them. A tampered payload would not be caught by
  envelope verification. Payload integrity in transit is a D05 concern
  (the delivery must bind payload bytes to the envelope). D03's atomicity
  guarantee is about the envelope-to-outbox-row link on the origin node.
- **D03-OPEN-2 — The envelope carries no `issued_at`.** Key validity
  windows (`validFrom`/`validUntil`) therefore cannot be enforced at
  verification; only key state (ACTIVE/ROTATED-in-grace/REVOKED) is. A
  later version may add `issued_at` (it would change the envelope and the
  vectors — a D04/D06 decision, not D03's).
- **D03-OPEN-3 — Node-key rotation has no application path.** D02's
  `applyKeyRotationRecord` only handles IDENTITY_DELEGATION keys. D03
  proves verification under rotation (directories built by hand in tests);
  the rotation ceremony for the node key itself is D04/D06.
- **D03-OPEN-4 — D01 vector fixture note (not a D03 defect).** The
  envelope vectors in `docs/protocol/vectors/d01-vectors.json` carry the
  expected canonical JSON as an 11th field (`canonicalJson`) inside
  `value`, so the raw vector object fails the envelope schema's
  `additionalProperties: false`. The D03 test strips that artifact before
  verifying (and asserts the recorded canonical JSON reproduces exactly).
  A future D01 cleanup could move `canonicalJson` to a sibling key, as
  the transfer-contract vector already does.

## Layout

- `src/envelope.ts` — build/verify the D01 envelope (8 steps, in order).
- `src/eligibility.ts` — allowlist + privacy gate.
- `src/replay.ts` — pure idempotent applier (applied / duplicate / held /
  rejected).
- `src/index.ts` — public exports.
- `sql/001_federation_outbox_envelopes.sql` — proposed DDL for M2.
- `test/federation-vectors.test.mjs` — unit + vector tests (`node --test`).

The database-backed proof (atomic commit, concurrent sequence allocation,
DB-backed replay) lives in
`services/greenfield-api/tests/gf-d03-outbox-proof.integration.test.ts`
(vitest, skipped without `MODULA_TEST_DATABASE_URL`). The store it exercises
is `services/greenfield-api/src/federation/outbox-store.ts`; nothing in
production calls it yet — M2 wires it in.

## Running the tests

    pnpm --filter @modula/greenfield-federation build
    pnpm --filter @modula/greenfield-federation test

Package tests are `node --test` and are NOT run by CI (same as D02's
package). The vitest proof test runs in CI as part of `pnpm api:test`.
