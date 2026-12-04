# 01 — Node Identity

Status: proposed design specification. This document certifies the node ID
format that GF-D01-01 delegated to this mission and GF-D02-01 proposed as a
candidate. It also defines node short names and restates the key separation
the bootstrap must preserve.

## Node ID format — CERTIFIED

Format: `gf-node:<uuidv7>`.

This certifies the candidate format from `packages/greenfield-identity`
(GF-D02-01 §4). The delegation package already accepts it; this mission
certifies it, so D09 may mint the first real node IDs in this format and the
format is frozen from here: a node ID minted after this certification must
never change shape.

Requirements (from D01 02-node-discovery.md) and how the format satisfies
them:

| Requirement | Satisfied by |
|---|---|
| Globally unique | UUIDv7 core: 48-bit Unix-millisecond timestamp + 62 bits of cryptographic randomness (RFC 9562). |
| Stable for the life of the node | Minted once at bootstrap; the node ID never changes while the node lives. |
| Greenfield-namespaced | The `gf-node:` prefix. |
| Never a bare UUID | The prefix makes a node ID unmistakable against a bare account ID (`<uuidv7>`) or a principal ID (`gf-principal:<uuidv7>`) in logs, envelopes, database columns and manifests. Confusing the three is the single most likely federation bug; the prefixes exist to make it impossible. |
| Never reused after retirement | A retired node ID goes on the directory tombstone list (05-lifecycle.md). Minting must never re-issue a tombstoned ID; UUIDv7 randomness makes accidental re-issue negligible, and the directory rejects a registration that reuses one. |

Validation: prefix `gf-node:` + strict UUIDv7 shape (version nibble `7`,
variant `8`/`9`/`a`/`b`). Anything else rejects. The reference
implementation is `mintNodeId` / `parseNodeId` / `isNodeId` in
`packages/greenfield-identity/src/principal.ts`; the bootstrap CLI
(`tools/node-bootstrap/bootstrap-node.mjs`) mints with the same rule and
its test cross-checks the shape.

Minting: once, at bootstrap, on the node itself. No central minting
service: any operator can mint a node ID, because uniqueness comes from
UUIDv7 randomness, not from a registry. The registry's job is to record
and tombstone IDs, not to issue them. (Contrast with principals, which are
minted at account creation by the home node — D09/M1.)

## Node short name

- Operator-chosen, human-readable name for the node, e.g. `modula`,
  `north-node`, `testnet-2`.
- Validated with the same character rule as handles (D02 §6): 3–30 chars,
  lowercase, letters/numbers/single separators. The rule is the existing API
  rule (`services/greenfield-api/src/accounts/handle.ts`); D09/M1 should
  extract it to a shared contract rather than keeping three copies.
- Unique in the node registry. First-come-first-served on registration;
  there is no reservation right for a short name, and no squatting: a
  `pending` registration holds its short name for 7 days, then releases it.
- Used for `handle@node` display qualification (D02 §6): the display form
  for disambiguating two principals with the same handle on different nodes
  in cross-node contexts. It is not a claim and not a new handle.
- Reserved short names (never registerable): `modula` (the first-party
  operator's node), `master`, `greenfield`, `system`, `relay`, `test`
  (the `test` name is reserved so a local proof can never look like a real
  node in a listing). The first-party production node registers as `modula`
  at D06; until then the name is held, not usable by another operator.

## The three identifiers — never confuse them

| Identifier | Format | Scope | Changes on relocation? |
|---|---|---|---|
| Account ID | `<uuidv7>` (bare) | One node | Reissued by the destination (V2; D02 §2). |
| Principal ID | `gf-principal:<uuidv7>` | Global, portable | Never (D02 §3). |
| Node ID | `gf-node:<uuidv7>` | Global, one node | Never — a node keeps its ID for life; retirement tombstones it. |

## Key separation at bootstrap

The bootstrap mints exactly two keys on the node (D02 §8):

| Purpose | Signs | Notes |
|---|---|---|
| `NODE_IDENTITY` | Node discovery manifests; key rotation/revocation records | Long-lived trust anchor. Generated at bootstrap; see 03-node-manifest.md for rotation (re-key event) and compromise (decommission). |
| `IDENTITY_DELEGATION` | Delegations only | Rotated on schedule and on compromise (D02 §8, 7-day grace). |

`PUBLISHER_RELEASE` and `SETTLEMENT` keys are NOT minted at bootstrap.
A node that publishes modules uses the existing Vault/publisher signing
system; a node that settles DIMON uses settlement keys when DIMON exists.
Minting them at bootstrap would widen the blast radius of a node key
compromise for no benefit.

Rules the bootstrap must enforce (D02 §8, applied here):

- Private keys are generated ON the node (node:crypto, Ed25519) and never
  transmitted, never copied from another node, never committed to a repo.
- Key descriptors carry `keyId`, `purpose`, `algorithm` (`Ed25519`),
  SPKI DER public key (base64), validity window, state, rotation lineage
  (the D02 `GreenfieldKeyDescriptor` shape, published in the manifest).
- Key IDs are node-scoped and human-meaningful: `node-identity-01`,
  `del-YYYY-MM-DD-01`. A key ID must never be reused on the same node,
  including across rotations.
- Purpose is checked BEFORE the signature in every verification (the D02
  load-bearing rule): a cross-purpose key can never authorise a statement
  outside its purpose, even if its signature would verify. The manifest
  vectors pin this down (vector `manifest-wrong-purpose`).
