# 07 — Node runtime seam: identity, pinned directory, inbox adapter

Status: built and tested, **not mounted, not running anywhere**
(2026-12-14). No route, no migration, no peer, no production change.
Federation remains off by default in every process; this slice is the
code a future mount would call, proven in isolation so the mount itself
stays small and reviewable.

Implementation:
`packages/greenfield-federation-delivery/src/node-identity.ts`,
`directory-snapshot.ts`, `inbox-handler.ts`. Tests:
`services/greenfield-api/tests/gf-node-identity-inbox.test.ts` (pure,
disposable temp directories; the D05 inbox store is proved against real
databases in `gf-d05-delivery-proof`).

## Why this slice

The 2026-12-14 audit found D02–D06 real as proofs, with three concrete
gaps between them and any runtime:

1. The API had **no federation config at all**, and nothing could load
   the node identity the D04 CLI / `ops/node` write to disk.
2. D05 peer resolution could verify Master root → directory document →
   manifest, but only a test fixture could supply those inputs.
3. The D05 inbox store takes the peer node id and key directory as
   inputs — supplied by a test fixture in the proof. Turning an unauthenticated body
   into those inputs is exactly where a naive route would trust the
   body's claimed origin.

## What now exists

- **Strict config** (`parseFederationNodeConfig`): off unless
  `MODULA_FEDERATION_ENABLED` is exactly `true`; ambiguous booleans and
  leftover paths next to a disabled flag are errors; enabling requires
  absolute `MODULA_FEDERATION_NODE_DIR`,
  `MODULA_FEDERATION_DIRECTORY_SNAPSHOT` and
  `MODULA_FEDERATION_TRUST_ROOTS`. Disabled config reads no file and
  holds no key material.
- **Identity loading** (`loadNodeIdentity`): verifies the manifest
  under the D04 chain (including the hash chain when
  `node-manifest.previous.json` exists), cross-checks `node.json`,
  refuses `local_proof` unless `MODULA_FEDERATION_ALLOW_LOCAL_PROOF=true`,
  refuses group/world-readable key files, and proves the private key is
  exactly the ACTIVE `NODE_IDENTITY` key the manifest advertises.
  Callers receive an ack-signer closure, never the key.
- **Pinned directory** (`loadDirectorySnapshot`): operator-provided
  Master public roots (`greenfield-pinned-trust-roots/1.0`, obtained out
  of band, never fetched or defaulted) plus one Master-signed directory
  document and the manifests it names
  (`greenfield-directory-snapshot/1.0`). Bad Master signature rejects
  the whole snapshot; duplicate records, unnamed manifests, future
  documents and unknown fields all refuse.
- **Inbox adapter** (`createFederationInboxHandler`): size cap from
  this node's own verified manifest before parsing; the claimed origin
  is only a lookup hint; the nonce header must equal the frame nonce;
  the peer is resolved through the signed snapshot, so the store
  verifies signatures against the directory's keys, never keys the
  request supplied; self-delivery and unallowed local-proof peers
  refuse. Stale-snapshot and suspension failures are retryable 503s so
  a good envelope is never dead-lettered for this node's staleness;
  unknown/revoked/retired/untrusted origins are terminal 403s; store
  error text never reaches a peer.

## Blockers before anything mounts (honest list)

1. **Principals.** No account has a `gf-principal:` id yet (M1 is a
   blocked draft). The v1.0 envelope names no destination node, so
   "is this principal ours?" cannot be asked — a mounted inbox would
   accept any certified peer's envelope for anyone. Principals plus a
   destination/eligibility policy come first.
2. **Tables.** Outbox, inbox, nonce, quota and directory DDL are proof
   SQL, not numbered migrations. The migration queue is blocked ahead
   of this work; no number was taken here.
3. **Master roots ceremony.** No Master key or roots exist. Who holds
   the Master key, how the first roots are issued out of band (D06 U14),
   and how a Child is certified are operator decisions for Andrei —
   this slice only defines the pinned-roots file a node would consume.
4. **Manifest renewal.** Manifests live at most 7 days and nothing
   re-issues one. The loader and handler refuse an expired identity
   rather than ignoring expiry, so renewal (with hash chain) is owed
   before a node can stay enabled.
5. **Directory client.** A pinned snapshot goes stale within 24h by
   design. Fetching, refreshing and rollover verification against a
   real directory service are still to build; until then an enabled
   node needs an operator to replace the snapshot file.
6. **Edge limits.** A mounted route needs a Fastify body limit and rate
   limit in front of the adapter's bounded parse; per-peer quota inside
   the store only starts once the peer is resolved.
7. **A real peer.** No second certified node exists. The first mount
   should be between test nodes on a host Andrei chooses, with
   `local_proof` explicitly allowed there and nowhere else.

Nothing in this slice changes the audit's verdict: one node runs in
production, nobody can migrate yet, and no account has a principal.
What changed is that the identity, directory and inbox seams now have
one tested, fail-closed implementation instead of three test fixtures.
