# ADR-017: Greenfield Second Node Bootstrap

Date: 2026-12-03
Status: Proposed
Mission: GF-D04-01 (docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md §19)
Spec: docs/node/

## Context

GreenField runs today as a single node (production VPS, Docker Compose:
Postgres 16.9, Redis 7.4, API + worker built from the repo, Vault on a
separate network). The federation programme (V2 architecture document,
v2026.12.03.2) requires independent nodes, but until now there was no
defined way to create one: no node ID format, no bootstrap procedure, no
signed manifest, no directory record, no lifecycle. GF-D01-01
(docs/protocol/, PR #324) explicitly delegated the node ID format, the
discovery record fields, the capability advertisement shape, and node
enrollment/certification/bootstrap to this mission. GF-D02-01
(packages/greenfield-identity/, PR #325) proposed `gf-node:<uuidv7>` as the
candidate node ID format and defined the key purposes the bootstrap must
use.

## Decision

Adopt the node bootstrap design in docs/node/:

- Node ID format is `gf-node:<uuidv7>`, certified here (this certifies the
  D02 candidate; the format is frozen from here).
- A node is the production compose shape re-instantiated with node-scoped
  values (own Postgres, Redis, media, env, network, ports, keys, backups,
  release record). The independence checklist (docs/node/02-bootstrap.md
  §2) is the definition of "independent"; the preview compose
  (ops/docker/compose.preview.yml) is named as the anti-pattern because it
  shares the production env file, media volume and API port.
- The signed node manifest (`greenfield-node-manifest/1.0`) is the node's
  self-description: identity, short name, operator, API base URL, TLS
  fingerprint, key directory, capabilities, release SHA, 7-day lifetime,
  hash chain, `local_proof` flag. Canonicalised with the historical
  sorted-key canonicaliser, digested with SHA-256, signed Ed25519 by the
  NODE_IDENTITY key. Verification is ten ordered fail-closed steps, with
  purpose checked before signature (the D02 load-bearing rule).
- The node directory is the Master authority directory's record of nodes
  (registration, certification, suspension, revocation, retirement). The
  record format, the proof-of-possession challenge, the discovery record
  (`greenfield-discovery-record/1.0`, Master-signed, ≤ 24h), the capability
  advertisement shape and the trust levels are defined here; the directory
  runtime service is D06. No new database table in this mission.
- Lifecycle answers EXT-001/EXT-002: registration/certification procedure
  step by step; suspension/revocation only by the Master directory
  authority; retirement requires resident accounts migrated out first and
  tombstones the node_id; ownership change survives only on an attested
  key handover, otherwise the node retires.
- Revocation propagation in v1.0 is pull-based with a 24h bound; there is
  no push channel (D05 work). Stated as an honest gap, not a silent
  assumption.
- The host for a production second node is NOT decided here. The
  acceptance test is a disposable local proof (Docker on one host,
  loopback URLs, `local_proof` manifests, which can never be certified).

## Consequences

- D05 can now build authenticated two-node delivery against a real
  bootstrap and a real manifest format, instead of against a hypothetical
  node.
- D06 implements the directory runtime against the record format defined
  here, instead of designing it.
- D09 mints the first real node IDs in the certified format.
- The bootstrap CLI (`tools/node-bootstrap/bootstrap-node.mjs`) is the
  instrument for the FIRST-20 §19 acceptance test (two nodes start locally
  with separate DB/media; signed node manifest verifies with D01 vectors).
- A local-proof manifest can never become a production node by accident:
  the `local_proof` flag and the directory's refusal to certify it are
  structural, not conventional.
