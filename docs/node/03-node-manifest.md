# 03 — Signed Node Manifest

Status: proposed design specification. The node manifest is the node's
signed self-description. It is the document a peer or the directory checks
before trusting anything the node says. It is the discovery analogue of the
federation event envelope (D01 03-envelope.md) and the delegation (D02 §5):
same canonicalisation, same digest rule, same Ed25519 signature, same
fail-closed verification order.

## Fields

All fields are required unless stated. Field order in transit is
irrelevant: canonicalisation defines the signed bytes.

| Field | Type | Notes |
|---|---|---|
| protocol_version | string | Exactly `greenfield-node-manifest/1.0` in this version. |
| node_id | string | `gf-node:<uuidv7>` (01-node-identity.md). |
| short_name | string | Node short name (01-node-identity.md). |
| key_id | string | The NODE_IDENTITY key that signed this manifest. Needed during key-rotation overlap, when two NODE_IDENTITY descriptors exist. |
| operator | object | `{ name: string, contact: string }` — the operator's public name and public contact (handle or email). No other operator PII is published. |
| api_base_url | string | The node's public API base URL. HTTPS for a production node. A loopback `http://127.0.0.1:<port>` URL is allowed ONLY when `local_proof` is true. |
| tls_fingerprint | string \| null | Lowercase hex SHA-256 of the SPKI DER of the TLS leaf certificate presented at `api_base_url`. `null` only when `local_proof` is true (no public certificate on loopback). |
| key_directory | object | The node's `GreenfieldKeyDirectory` (D02 `src/keys.ts`): `{ nodeId, keys: [...] }` — the NODE_IDENTITY + IDENTITY_DELEGATION descriptors (SPKI DER base64, validity window, state, rotation lineage). A peer needs only this manifest plus the Master trust root to verify the node. |
| capabilities | object | Capability advertisement (04-node-directory.md §4). |
| release_sha | string | 40-hex source release SHA the node runs (ties to the deploy labels `org.opencontainers.image.revision`). |
| issued_at | string | ISO 8601 issuance time. |
| expires_at | string | ISO 8601 expiry; lifetime ≤ 7 days (see §4). |
| previous_manifest_hash | string \| null | Hex SHA-256 of the canonical JSON of the previous manifest (payload + signature), or null for the first manifest. Hash chain, as in D02 §5.4. |
| local_proof | boolean | `true` only for disposable local proofs (02-bootstrap.md §5). A certified directory MUST reject a `local_proof` manifest for certification. |
| digest | string | Lowercase hex SHA-256 of the canonical JSON of the manifest without `digest` and `signature` (see §2). |
| signature | string | Base64 Ed25519 signature over the UTF-8 bytes of the same canonical JSON, by the NODE_IDENTITY key named in `key_id` (see §2). |

## Canonicalisation, digest, signature

- Canonical form is the historical sorted-key canonicaliser in
  `packages/greenfield-protocol/src/canonical-json.ts`
  (`canonicalJsonStringify`): object keys sorted (UTF-16 code-unit order,
  as implemented), no insignificant whitespace, arrays preserve order.
  The strict NFC / code-point canonicaliser is NOT used for manifests.
  One canonical form per object type: federation envelopes, delegations
  and node manifests all use the historical canonicaliser, nothing else.
- `digest = SHA-256 hex of canonicalJson(manifest without digest and
  signature)`. The digest covers the thirteen fields other than `digest`
  and `signature`.
- Signature: Ed25519, base64 standard alphabet with padding, over the
  UTF-8 bytes of the same canonical JSON. Signed by the node's
  NODE_IDENTITY key — never by the IDENTITY_DELEGATION key, never by a
  publisher or settlement key.
- Numbers follow JSON.stringify behaviour on the sorted structure.
  Manifests must not contain undefined, bigint, function, symbol, Date
  or cyclic values.

## Worked shape (reference vector manifest-minimal)

Unsigned manifest (field order as written is irrelevant):

    {
      "protocol_version": "greenfield-node-manifest/1.0",
      "node_id": "gf-node:0196a1b2-0000-7000-8000-0000000000a1",
      "short_name": "proof-a",
      "key_id": "node-identity-01",
      "operator": { "name": "Test Operator", "contact": "operator@test.modula" },
      "api_base_url": "http://127.0.0.1:4120",
      "tls_fingerprint": null,
      "key_directory": { "nodeId": "gf-node:0196a1b2-0000-7000-8000-0000000000a1", "keys": [ "..." ] },
      "capabilities": { "protocol_versions": ["gf-fed-1.0"], "domains": ["profile", "posts", "follows"], "max_envelope_bytes": 1048576, "relay_supported": false, "mailbox": false, "live_streaming": false },
      "release_sha": "0000000000000000000000000000000000000000",
      "issued_at": "2026-12-03T22:00:00.000Z",
      "expires_at": "2026-12-10T22:00:00.000Z",
      "previous_manifest_hash": null,
      "local_proof": true
    }

The exact canonical JSON, digest and signature are in the reference
vectors (`docs/node/vectors/d04-vectors.json`, vector `manifest-minimal`),
produced by the real canonicaliser and real Ed25519 keys. The verifier
(`packages/greenfield-protocol/scripts/verify-d04-vectors.mjs`) recomputes
them; a manifest that does not recompute exactly is a rejection, not a
warning.

## Lifetime

Maximum 7 days (normative in v1.0: a manifest with a longer lifetime rejects as `TTL_EXCEEDED` in step 8. The bound is tunable only by spec revision, not by operator policy or configuration). A manifest is a
short-lived presentation document; long-lived authority stays in the
directory record. The bound keeps a stolen manifest useful for at most a
week, and only until the next manifest re-issue or key revocation.
Re-issue is cheap: the node re-signs a fresh manifest with the same keys
and links it with `previous_manifest_hash`. A re-issued manifest supersedes
the old one; peers keep the newest valid manifest per node.

## Verification steps (normative)

Checks run in this order; the first failure wins with a machine-readable
reason. There is no "valid with warnings". Mirrors D02 §5.5, applied to
manifests.

1. **Shape** — object; `protocol_version` exactly
   `greenfield-node-manifest/1.0`; `node_id` parses as `gf-node:<uuidv7>`;
   `short_name` passes the handle rule; `api_base_url` is a valid URL
   (HTTPS unless `local_proof` is true); non-empty `signature`;
   ISO 8601 `issued_at`/`expires_at`; `previous_manifest_hash` string or
   null. → `MALFORMED`.
2. **Node match** — `key_directory.nodeId` equals `node_id`.
   → `NODE_MISMATCH`.
3. **Key resolution** — `key_id` exists in the key directory.
   → `UNKNOWN_KEY`.
4. **Purpose** — the key's purpose is `NODE_IDENTITY`. Checked BEFORE
   the signature: a cross-purpose key can never authorise a manifest, even
   if its signature would verify. → `WRONG_KEY_PURPOSE`.
5. **Key state** — `REVOKED` rejects absolutely. `ROTATED` verifies only
   manifests issued BEFORE the rotation and observed inside the 7-day
   grace window; a manifest issued after rotation rejects as
   `KEY_SUPERSEDED`; after the window, `KEY_ROTATED_EXPIRED`.
6. **Signature** — Ed25519 over the canonical payload.
   → `BAD_SIGNATURE`.
7. **Digest** — recompute the canonical JSON and the SHA-256 digest;
   reject on mismatch. → `DIGEST_MISMATCH`.
   (Ordering note: this procedure checks signature (step 6) before digest
   (step 7); the discovery-record procedure in 04-node-directory.md §3
   checks digest before signature. The difference is intentional and
   outcome-equivalent — the two checks are independent, so the
   accept/reject decision is the same either way; only which reason is
   reported first differs when both fail.)
8. **Time** — `issued_at` in the future → `NOT_YET_VALID`; `expires_at`
   passed → `EXPIRED`; lifetime over 7 days → `TTL_EXCEEDED`.
9. **Hash chain** — link mismatch → `BROKEN_CHAIN`.
10. **Local proof** — `local_proof: true` is NOT a rejection of the
    cryptography: the manifest verifies, but the verifier reports
    `LOCAL_PROOF`, and a directory MUST NOT certify it. Certification
    requires a production manifest (`local_proof: false`, HTTPS
    `api_base_url`, non-null `tls_fingerprint`).

**Caller rule (load-bearing, same as D02 §5.5):** the key directory is
trust input and must come from the manifest itself — which is only safe
because the manifest's signature is verified against the NODE_IDENTITY
key the directory names, and the directory record for the node is itself
signed by the Master (04-node-directory.md). A manifest verified against a
key directory an attacker supplied proves nothing: an attacker node can
always issue a self-consistent manifest under its own keys. What makes a
manifest trustworthy is the chain: Master trust root → signed directory
record naming the node's manifest digest → manifest whose signature
verifies under the key directory it carries. A bare manifest with no
directory record is `unverified` trust (04-node-directory.md §5).

## NODE_IDENTITY rotation and compromise

Rotation is for hygiene; compromise is for decommissioning. D02 §8 states
the NODE_IDENTITY key itself cannot be revoked by a record it signs, and
defers node decommissioning to D04/D06. This is the D04 answer:

- **Rotation (re-key event).** The node generates a new NODE_IDENTITY key
  and issues a `NodeIdentityRotationRecord` signed by the OLD NODE_IDENTITY
  key (defined below — it is NOT D02's `KeyRotationRecord`, which is
  delegation-only). The directory carries both descriptors during a 7-day
  overlap; manifests signed by the old key verify inside the overlap,
  manifests signed by the new key verify after it. After the overlap the
  old key becomes `ROTATED` and stops verifying new manifests.
- **Compromise.** If the NODE_IDENTITY private key is stolen, there is no
  in-place recovery: the trust anchor itself is untrusted. The node is
  DECOMMISSIONED (05-lifecycle.md): the directory marks it `revoked`,
  publishes the revocation, and the node's accounts must be migrated out
  (D09/M6) or recovered under EXT-004. A replacement node is a NEW node
  with a NEW node_id. Rotation alone must never be used as the response to
  a compromised NODE_IDENTITY key — the same backdating hole D02 §8 names
  for delegation keys applies here with worse consequences, because the
  attacker could sign a fresh manifest and a rotation record.

### NodeIdentityRotationRecord

D02's `KeyRotationRecord` cannot carry a NODE_IDENTITY rotation: its type
documents `newKey` as IDENTITY_DELEGATION-only, and
`applyKeyRotationRecord` throws unless old and new keys are both ACTIVE
IDENTITY_DELEGATION (`packages/greenfield-identity/src/keys.ts`). D02's
rotation machinery is delegation-only and MUST NOT be reused for
NODE_IDENTITY rotation. The NODE_IDENTITY rotation record is a distinct
shape, defined here (this closes the D02 §8 deferral, which assigned the
NODE_IDENTITY rotation lifecycle to D04):

```json
{
  "nodeId": "gf-node:<uuidv7>",
  "oldKeyId": "node-identity-01",
  "newKey": { "keyId": "node-identity-02", "purpose": "NODE_IDENTITY",
    "algorithm": "Ed25519", "publicKeyDerBase64": "<SPKI DER base64>",
    "validFrom": "<ISO 8601>", "validUntil": "<ISO 8601 or null>",
    "state": "ACTIVE", "rotatedFromKeyId": null, "rotatedAt": null },
  "rotatedAt": "<ISO 8601>",
  "signature": "<base64 Ed25519 over the canonical JSON of this record without `signature`, by the OLD NODE_IDENTITY key>"
}
```

Apply rules (the D06 directory runtime implements these; the reference
vector `node-identity-rotation-record` pins them):

1. `nodeId` matches the directory's node. 2. `rotatedAt` is not in the
   future (against the verifier's observation time). 3. The old key exists
   and is an ACTIVE NODE_IDENTITY key. 4. The new key has a fresh `keyId`
   (not already in the directory), purpose `NODE_IDENTITY`, state ACTIVE.
   5. The new key's validity window covers `rotatedAt`
   (`validFrom <= rotatedAt <= validUntil`, or `validUntil` null) — negated
   comparisons, so an unparseable date fails too, as in D02. 6. The
   signature verifies under the OLD NODE_IDENTITY key's public key. On
   success the directory returns a NEW directory: the old key becomes
   `ROTATED` with `rotatedAt` set, the new key is appended ACTIVE with
   `rotatedFromKeyId` set to the old key's ID. Any failure throws and the
   directory is unchanged — a bad rotation record must never partially
   apply.
