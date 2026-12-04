# 06 — Node Conformance

Status: proposed design specification. A node claims GF-FED-1.0 node
conformance only when it satisfies every MUST below and passes the
reference vectors. Conformance is self-assessed in v1.0; certification is
EXT-070.

## MUST

- Mint the node ID exactly as 01-node-identity.md: `gf-node:<uuidv7>`,
  once at bootstrap, never reused after retirement.
- Generate the NODE_IDENTITY and IDENTITY_DELEGATION keys on the node
  (Ed25519), keep the private keys on the node, never transmit or commit
  them. Keep key purposes separate (D02 §8); never mint publisher or
  settlement keys at bootstrap.
- Satisfy the independence checklist in 02-bootstrap.md §2 in full: own
  Postgres, Redis, media, env, network, ports, keys, backups, release
  record. Never share an env file, a media volume, a port or a password
  with another node.
- Emit the signed node manifest exactly as 03-node-manifest.md: all
  sixteen fields, canonical JSON via the historical canonicaliser, SHA-256
  digest, Ed25519 signature by the NODE_IDENTITY key, lifetime ≤ 7 days,
  hash chain.
- Verify inbound manifests and discovery records with all verification
  steps in order (03-node-manifest.md §5, 04-node-directory.md §3). No
  step may be skipped for trusted peers. Purpose is checked before the
  signature, always.
- Never certify a `local_proof` manifest; never present one as a
  production node.
- Register through the directory flow (04-node-directory.md §2) and pass
  the proof-of-possession challenge. Never claim a capability the node
  does not implement.
- Re-check revocation state before accepting authority-changing events
  (04-node-directory.md §6). Fail closed for writes when the directory is
  unreachable.
- Keep the manifest current: re-issue before expiry, linked by
  `previous_manifest_hash`. Never serve an expired manifest as current.

## SHOULD

- Re-issue the manifest on every release change, so `release_sha` always
  matches the running image.
- Retain dead letters and audit logs for federation events (D01 §07).
- Publish node capability advertisements in discovery records
  (04-node-directory.md §4).

## Acceptance evidence (FIRST-20-MISSIONS §19)

### Test 1 — Two nodes start locally with separate DB/media

Run the local proof (02-bootstrap.md §5):

1. Bootstrap node A and node B with the CLI (different short names,
   projects, ports, media dirs). Both manifests carry `local_proof: true`.
2. Start both compose projects. Both must reach healthy: Postgres
   `pg_isready`, Redis `PING`, API `/v1/health/live`, `/v1/version`
   reporting the release SHA from each manifest.
3. Prove separation:
   - `docker volume inspect` shows distinct Postgres volumes and distinct
     media directories for A and B.
   - Write a probe row through node A's API (e.g. create a test post as
     a test account on A) and show it absent from node B's database
     (`SELECT` on B returns zero rows for the probe). A row present on B
     fails the test: the nodes share a database.
   - The two manifests have different `node_id`, different
     `key_directory` public keys, different `api_base_url`, different
     `tls_fingerprint` (both null for the proof), and different
     `release_sha` only if the releases differ (same release is fine —
     independence is about data and keys, not about the release).
4. Record the outputs: both `/v1/health/live` responses, both
   `/v1/version` responses, the volume list, and the probe-row query
   results. The CLI test (`tools/node-bootstrap/bootstrap-node.test.mjs`)
   proves the bootstrap half of this (two CLI runs produce independent
   configs); the live start half is the operator's runbook step and is
   recorded the same way.

What counts as PASS: both nodes healthy at the same time, on the same
host, with provably separate DB/media/keys. What counts as FAIL: either
node unhealthy, any shared volume/env/port/password, or the probe row
visible on the other node.

### Test 2 — Signed node manifest verifies with D01 vectors

1. Run `pnpm --filter @modula/greenfield-protocol test:vectors:d04`
   (runs `packages/greenfield-protocol/scripts/verify-d04-vectors.mjs`).
   Exit 0 only if every vector behaves exactly as its expected outcome
   demands: `manifest-minimal` and `manifest-key-order` recompute
   byte-identical canonical JSON, digest and signature; `manifest-
   discovery-record` recomputes the Master-signed record;
   `manifest-tampered` is detected as a digest/signature mismatch;
   `manifest-expired` is detected as expired; `manifest-wrong-purpose`
   rejects on purpose before signature; `manifest-unknown-key` rejects as
   unknown key; `manifest-local-proof` verifies cryptographically and is
   flagged certification-ineligible; `manifest-chain-ok` links to
   manifest-minimal's hash; `manifest-broken-chain` rejects as
   BROKEN_CHAIN; `manifest-key-superseded` rejects a manifest issued
   after rotation; `manifest-key-rotated-expired` rejects a manifest
   observed past the rotation grace window; `node-identity-rotation-
   record` applies a NODE_IDENTITY rotation (old key ROTATED, new key
   ACTIVE).
2. The verifier cross-checks against the REAL canonicaliser
   (`packages/greenfield-protocol/src/canonical-json.ts`, imported
   directly — Node >= 22.18 type stripping, no build step) and node:crypto
   Ed25519 (the same algorithm as D02's `crypto.ts`). It does not
   mirror them.
3. Additionally, verify a manifest the CLI actually produced:
   `node tools/node-bootstrap/bootstrap-node.mjs verify <manifest.json>`
   (or the CLI's built-in self-verification, which runs the core peer
   checks at bootstrap time — the hash-chain check lives in the
   directory verifier, D06).

## Out of scope for GF-D04-01 conformance

Two-node event delivery (D05), the account transfer (D09/M6), federation
of social objects (D10/M5), the Master directory runtime (D06), and the
migration engine. Each has its own mission and its own conformance bar.
A node can be D04-conformant and still not be a federation peer until D05
lands — that is the intended sequencing, not a gap in this mission.
