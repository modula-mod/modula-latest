# GF-D04-01 — Second Node Bootstrap

Status: proposed design specification. Nothing in this directory is runtime
behaviour: no routes, no migrations, no flags, no /v1 wire change, no
production peers. This mission designs the bootstrap that produces a second,
independent GreenField node and the signed manifest by which the network
learns to trust it.

Mission: GF-D04-01 (`docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md` §19,
owner Mosaic). Base: modula-latest main. Depends on GF-D01-01 (merged as
PR #324). GF-D05-01 (authenticated two-node delivery) depends on this
mission and GF-D03-01.

## Acceptance (FIRST-20-MISSIONS §19 — this supersedes the V3 "not specified")

1. Two nodes start locally with separate DB/media.
2. Signed node manifest verifies with D01 vectors.

The evidence procedure for both is in 06-conformance.md. The bootstrap CLI
(`tools/node-bootstrap/`) is the instrument that makes test 1 runnable; the
reference vectors (`docs/node/vectors/d04-vectors.json`, verified by
`packages/greenfield-protocol/scripts/verify-d04-vectors.mjs`) are the
evidence for test 2.

## Documents

| File | Contents |
|---|---|
| 01-node-identity.md | Node ID format (certified here), node short names, key separation. |
| 02-bootstrap.md | What a node consists of, the independence checklist, the bootstrap procedure, the local-proof runbook. |
| 03-node-manifest.md | The signed node manifest: fields, canonicalisation, verification, rotation, lifetime. |
| 04-node-directory.md | The node directory, discovery records, capability advertisement, trust levels, revocation propagation. |
| 05-lifecycle.md | Node lifecycle: registration/certification, suspension/revocation, retirement/ownership change (answers EXT-001/EXT-002). |
| 06-conformance.md | Node conformance MUSTs and the acceptance evidence procedure. |
| schemas/ | JSON Schemas for the node manifest and the discovery record. |
| vectors/ | Reference vectors for the manifest and the discovery record. |

## Decisions certified here (D01 delegated these to D04)

- Node ID format is `gf-node:<uuidv7>` (01-node-identity.md). This certifies
  the candidate format proposed by GF-D02-01; the delegation package already
  accepts it.
- Discovery record exact fields and capability advertisement shape
  (04-node-directory.md).
- Node enrollment, certification and bootstrap mechanics (02-bootstrap.md,
  05-lifecycle.md).
- The revocation propagation model for v1.0: pull-based re-check with a
  bounded TTL; no push channel (04-node-directory.md).

## Non-goals

- Provisioning a host for the second node. The acceptance test is a
  disposable local proof (Docker on one host, loopback URLs, `local_proof`
  manifests). A production second node needs a host decision from Andrei —
  see 02-bootstrap.md §6. D04 picks no host and spends no money.
- Two-node event delivery (D05), the account transfer (D09/M6), federation
  of social objects (D10/M5), the Master directory runtime service (D06),
  node economics (EXT-005) and governance rollout (EXT-006/D13/D14).
- Mailbox/phone mechanics, DIMON, module marketplace economics.

## Terminology

Terms follow docs/protocol/01-overview.md (Node, Home node, Master, Child,
Principal, Envelope). Additions:

| Term | Meaning |
|---|---|
| Node manifest | The node's signed self-description (03-node-manifest.md): identity, keys, capabilities, release, TLS fingerprint. Signed by the NODE_IDENTITY key. |
| Node directory | The Master authority directory's record of nodes: registration, certification, suspension, revocation, retirement (04-node-directory.md). |
| Local proof | A disposable two-node run on one host for the acceptance test. Its manifests carry `local_proof: true` and can never be certified. |
| Trust level | `unverified`, `certified`, `suspended`, `revoked`, `retired` (04-node-directory.md). |
| Proof-of-possession | The directory's challenge: the node signs a random nonce with its NODE_IDENTITY key, proving it holds the private key it claims (04-node-directory.md). |

## Existing foundations (established, in the repo)

- GF-FED-1.0 (docs/protocol/, PR #324): envelope, canonical JSON, Ed25519,
  node discovery model, conformance bar.
- Portable identity (packages/greenfield-identity/, PR #325): principal
  format, delegation schema, four key purposes with rotation/revocation,
  15 reason codes, 24 adversarial vectors.
- Production node shape (ops/docker/compose.production.yml): Postgres
  16.9, Redis 7.4, API + worker built from the repo, Vault on a separate
  network, media at /var/lib/modula/greenfield-media, env under /etc/modula/.
  The bootstrap reproduces this shape; it does not redesign it.
- Deploy sequence (ops/deploy/greenfield-production.sh): build image with
  release-SHA + expected-migration labels, run `node
  dist/scripts/db-migrate.js`, verify the ledger matches the target, then
  start. The bootstrap reuses the same sequence for a new node.
- Preview compose (ops/docker/compose.preview.yml): the closest existing
  "second node locally" shape — and the anti-pattern. It shares the
  production env file, the production media volume, and the API port 4020,
  so it is NOT independent. 02-bootstrap.md §2 names exactly what must
  differ.

## Not established (do not treat as fact)

- Any second node, any node directory runtime, any Master key or trust
  root publication (D06).
- The host for a production second node.
- The revocation push channel (D05 work).
- Emergency account recovery for a permanently lost node (EXT-004 / D09).
