# GreenField Federation Protocol — GF-FED-1.0

**Status:** Proposed design specification (GF-D01-01).
**Spec version:** gf-fed-1.0.
**Base:** modula-latest main 3a74fa19, migration tip 132_greenfield_news_items.
**Scope:** versioned node / discovery / envelope protocol schema with canonical
JSON + signature rules and reference vectors. Spec + vectors only — no runtime
behaviour change, no change to the existing /v1 wire.

This spec turns the proposed federation design from
MODULA_MASTER_ARCHITECTURE_V2 (v2026.12.03.2) into a versioned, testable
contract. Everything marked **proposed** is design, not established fact.
What is established is cited to the repo (local protocol v0.1, canonical JSON,
hashing, envelopes) or to a founder decision.

## Documents

| File | Contents |
|---|---|
| 01-overview.md | Purpose, scope, terminology, Master/Child, versioning |
| 02-node-discovery.md | Node identity, home-node resolution, discovery, routing |
| 03-envelope.md | Federation event envelope: fields, canonicalisation, digest, signature |
| 04-transport.md | Peer security and delivery semantics |
| 05-transfer-contract.md | Transfer contract, cutover state machine, failure policy |
| 06-security-review.md | Threat model, mitigations, privacy boundary, open questions |
| 07-conformance.md | What a node must do to claim GF-FED-1.0 conformance |
| 08-delivery.md | Authenticated two-node delivery: wire binding, frame, acks, nonces, quotas (GF-D05-01) |
| schemas/federation-envelope.schema.json | JSON Schema for the envelope |
| schemas/transfer-contract.schema.json | JSON Schema for the transfer contract |
| vectors/d01-vectors.json | Reference vectors (canonical JSON, digests, Ed25519 signatures) |
| vectors/README.md | How the vectors were produced and how to verify them |

## Verifying the reference vectors

    node packages/greenfield-protocol/scripts/verify-d01-vectors.mjs

The verifier cross-checks against the REAL implementation
(packages/greenfield-protocol/src/canonical-json.ts, imported directly via
Node >= 22.18 type stripping — no build step), the real privacy-boundary
function (mustExcludeFromPublicStreams), node:crypto SHA-256 and Ed25519
verification against the recorded TEST-ONLY public key. Regenerate the
vectors with:

    node packages/greenfield-protocol/scripts/generate-d01-vectors.mjs --force

Regeneration creates a fresh test-only Ed25519 keypair; the committed
vectors file is the reference set.

## What this spec does NOT define

- The portable principal format and signed home-node delegation — GF-D02-01.
- Node enrollment, trust certification and bootstrap — GF-D04-01 / EXT-002.
- The wire binding (HTTP/gRPC) and two-node delivery — GF-D03-01 / GF-D05-01.
- The actual migration job (plan/consent, transfer, import, cutover) —
  this spec defines the contract and state machine the job must follow.
- Mailbox routing mechanics, phone number allocation, DIMON — open
  decisions (see 06-security-review.md and the migration report).

## Sources

- Mission GF-D01-01, docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md §16.
- MODULA_MASTER_ARCHITECTURE_V2 (v2026.12.03.2): protocol section
  (envelope fields, signature algorithm, event semantics, peer security),
  migration workflow (13-state cutover machine, 11 steps, failure policy,
  minimum acceptance), proposed transfer contract (20 fields).
- Migration report, ~/workspace/migration/REPORT.md §§8–9.
- Repo foundations: packages/greenfield-protocol (canonical-json.ts,
  hashing.ts, event-envelope.ts, record-envelope.ts, version.ts,
  visibility.ts), ADR-007 (sovereign identity, no custom DID).
- Founder decision FD-003 (2026-12-03): @modula.digital addresses and
  future Modula phone numbers are independent of the user's home node.
