# 04 — Node Directory

Status: proposed design specification. The node directory is the Master
authority directory's record of nodes. It is the logical control plane
(D01 01-overview.md): it registers, certifies, coordinates and revokes. It
must NOT hold private child data, proxy normal traffic, or share one
database / signing key across nodes. Local functions continue under bounded
cached trust during a Master outage.

This document defines the record format, the registration flow, the
discovery record, the capability advertisement shape, the trust levels and
the revocation propagation model. The directory RUNTIME service (persistence,
endpoints, Master key management) is D06 work; D04 defines the format and
the lifecycle transitions so D06 implements them, not reinvents them. D04
adds no database table and no migration: in v1.0 the directory is a signed
document held by the Master operator. The atlas
(`docs/architecture/decentralisation-atlas.json`) has no node tables today;
when D06 persists the directory, its tables must be classified there first
(the atlas `--check` refuses unclassified tables).

## 1. Directory record

One record per node. Fields:

| Field | Type | Notes |
|---|---|---|
| node_id | string | `gf-node:<uuidv7>`. |
| short_name | string | Unique in the registry; held 7 days by a `pending` registration, then released. |
| manifest_digest | string | `sha256:<hex>` of the node's current manifest (canonical JSON, payload + signature — the same hash as `previous_manifest_hash` links). |
| manifest_expires_at | string | ISO 8601; the directory must not serve a record whose manifest is expired. |
| status | string | `pending`, `certified`, `suspended`, `quarantined`, `revoked`, `retired` (§5, §7). |
| trust_level | string | `unverified` or `certified` (§5). Mirrors status but is the peer-facing value. |
| operator | object | `{ name, contact }` — copied from the manifest. |
| api_base_url | string | Copied from the manifest. |
| capabilities | object | Copied from the manifest (§4). |
| registered_at | string | ISO 8601. |
| certified_at | string \| null | ISO 8601, null until certified. |
| suspended_at / suspension_reason | string \| null | Set on suspension; cleared on reinstatement. |
| revoked_at / revocation_reason | string \| null | Set on revocation; never cleared. |
| retired_at | string \| null | Set on retirement; the node_id is then tombstoned. |
| record_expires_at | string | ISO 8601; the directory record itself expires (≤ 24h after issue). Peers must re-fetch past expiry (see §6). |

The directory publishes the record set as a signed document: the record
set canonical JSON, signed by the Master key (key management and trust-root
publication are D06). Peers verify the Master signature against the
published trust roots, then trust the records inside it. A record set with
a bad Master signature is rejected wholesale — never partially trusted.

## 2. Registration flow

Step by step (answers EXT-001's "registration and certification
procedure, step by step"):

1. **Bootstrap.** The operator runs the bootstrap CLI (02-bootstrap.md
   §3): node_id minted, keys generated on the node, manifest signed.
2. **Submit.** The operator submits the signed manifest to the Master
   directory. In v1.0 the submission is out-of-band: the signed manifest
   file delivered to the Master operator. D06 replaces this with an
   authenticated endpoint; the record format and the challenge below do
   not change.
3. **Verify.** The directory verifies the manifest with all ten steps in
   03-node-manifest.md §5. Any failure rejects the registration.
4. **Prove possession.** The directory sends the node a random nonce; the
   node signs it with its NODE_IDENTITY key and returns the signature.
   The directory verifies it against the manifest's key directory. This
   proves the registrant holds the private key it claims — a manifest
   alone proves nothing about possession, because a manifest is public.
5. **Record.** The directory creates the record with status `pending`,
   `trust_level: unverified`, and holds the short name for 7 days.
6. **Certify.** The operator evidences the certification checklist (§5).
   The directory sets status `certified`, `trust_level: certified`,
   `certified_at`. Only then do peers accept the node's discovery
   records and delegations.

Re-registration (manifest re-issue): the node submits a fresh manifest
with `previous_manifest_hash` linking the old one; the directory verifies
the chain and updates `manifest_digest` / `manifest_expires_at` without
changing status. A re-issued manifest with a broken chain rejects.

## 3. Discovery record

The Master's signed answer to "which node is authoritative for this
principal?" (D01 02-node-discovery.md). Fields:

| Field | Type | Notes |
|---|---|---|
| protocol_version | string | Exactly `greenfield-discovery-record/1.0`. |
| principal_id | string | `gf-principal:<uuidv7>` (D02 §3). |
| home_node_id | string | `gf-node:<uuidv7>` — the authoritative node. |
| authority_epoch | integer ≥ 1 | The authority epoch for this principal (D02 §5.3). |
| node_api_base_url | string | Copied from the directory record. |
| node_manifest_digest | string | `sha256:<hex>` of the home node's current manifest. |
| capabilities | object | Subset of the manifest's capabilities (§4). |
| issued_at | string | ISO 8601. |
| expires_at | string | ISO 8601; lifetime ≤ 24h (see below). |
| digest | string | SHA-256 hex of the canonical JSON without `digest` and `signature`. |
| signature | string | Base64 Ed25519 over the same canonical JSON, by the MASTER key — not by the node. |

Verification: version → shape → digest recompute → signature against the
published Master trust roots → expiry → `home_node_id` matches the
directory record for the principal's home node (when the verifier can
check the directory) → `node_manifest_digest` matches the directory
record's manifest digest. Any failure rejects. (Ordering note: this
procedure checks digest before signature; the manifest procedure in
03-node-manifest.md §5 checks signature (step 6) before digest (step 7).
The difference is intentional and outcome-equivalent — the two checks are
independent, so the accept/reject decision is the same either way; only
which reason is reported first differs when both fail.)

Lifetime ≤ 24h (proposed): the record is a short-lived routing answer.
If the Master is unreachable, requesters use the last cached record within
its bounded trust window; a cached record past expiry must not be used to
open writes (D01 02-node-discovery.md). The 24h bound is the bounded
cached trust window for discovery.

The Master key itself — generation, rotation, trust-root publication — is
D06. D04 defines the record shape and the verification; it does not mint
Master keys.

## 4. Capability advertisement

The exact shape D01 02-node-discovery.md asked D04 to define. It lives in
the manifest and is copied into the directory record and the discovery
record.

| Field | Type | Notes |
|---|---|---|
| protocol_versions | string[] | Federation protocol versions the node implements, e.g. `["gf-fed-1.0"]`. |
| domains | string[] | Federation domains the node supports, from the D00 atlas vocabulary: `profile`, `posts`, `follows`, `communities`, `modules`, `mailbox`, `calls`, `media`. A domain listed here must be implemented; claiming an unimplemented domain is a protocol violation (the directory may suspend). |
| max_envelope_bytes | integer | Maximum federation envelope size the node accepts (proposed default 1,048,576). |
| relay_supported | boolean | Whether the node can act as a relay for personal nodes (D01 02-node-discovery.md). `false` in v1.0. |
| mailbox | boolean | Whether the node federates mail. `false` in v1.0: mailbox migration policy is not established (V2 / V3 OD-001), so no node may claim it. |
| live_streaming | boolean | Whether the node offers live streaming. `false` in v1.0: no live-streaming exists anywhere in the server. |

## 5. Trust levels and certification

Trust levels (answers EXT-002's "what are the trust levels, and what
does each level permit"):

| Trust level | Status | Permits |
|---|---|---|
| `unverified` | `pending` | Listed in the directory. Peers may verify its manifest cryptographically but must NOT accept its discovery records, delegations, or authority-changing events. |
| `certified` | `certified` | Fully trusted: peers accept its discovery records, delegations, and authority-changing events (cutover, fencing) from this node. |
| (suspended) | `suspended` | Temporarily untrusted: the directory stops serving its records; peers must re-check before accepting authority-changing events from it. |
| (quarantined) | `quarantined` | Actively contained after a trust incident: the directory does NOT serve its records at all (not in the published record set, not by direct fetch); peers must NOT accept its discovery records, delegations, or authority-changing events; its envelopes are HELD (not applied, not dead-lettered). It cannot certify, register a new manifest, or have delegations accepted while quarantined. Exit is by Master lift only, and reinstatement requires re-certification (see §7). |
| (revoked) | `revoked` | Permanently untrusted: its key material is distrusted by all peers once the revocation is published. |
| (retired) | `retired` | Gone: the node_id is tombstoned; the directory serves the last-known record with status `retired` so peers fail closed. |

Certification checklist (answers EXT-002's "what security requirements
must an operator meet before certification"):

1. Operator identity established: named operator + public contact in the
   manifest.
2. Node runs a certified release: `release_sha` in the manifest is a
   main-branch release that passed CI (the deploy labels prove it).
3. TLS: a publicly trusted certificate whose SPKI fingerprint matches the
   manifest's `tls_fingerprint`. Loopback-only nodes (local proof) can
   never pass this item and can never be certified.
4. Keys generated on the node; private keys never transmitted. Proved by
   the proof-of-possession challenge (§2 step 4); generation itself is
   operator-attested — the attestation is a stated trust assumption, not a
   cryptographic proof.
5. Backups configured, and a restore drill proven before certification
   (the greenfield-v1 restore drill output, `ops/backup/
   greenfield-v1-restore-drill.mjs`). Ties to EXT-004.
6. Abuse contact published (`operator.contact` in the manifest).

## 6. Revocation propagation (v1.0)

There is NO push channel in v1.0 (D01 02-node-discovery.md names this as a
known gap; the push channel is D05 work). v1.0 is pull-based:

- Directory records carry `record_expires_at` (≤ 24h after issue).
- Peers MUST re-fetch the directory record before accepting
  authority-changing events (cutover, delegation acceptance, fencing).
  For routine reads, a cached record within its TTL is acceptable.
- Propagation delay bound: record TTL (24h) + the peer's re-check
  interval. A revocation is therefore visible to every conformant peer
  within 24h of publication, and immediately to any peer that re-checks.
- A peer that cannot reach the directory fails closed for writes: it does
  not accept authority-changing events on a stale record. Reads may use a
  cached record within its TTL; past expiry, reads of that node's data
  must also stop (the node may have been revoked).

This is weaker than a push channel and the spec says so plainly. The bound
is honest and enforceable; the push channel is a named D05 follow-up, not
a silent assumption.

## 7. Quarantine (D06)

V3's D06 purpose and the threat model both name quarantine ("quarantine
or revoke peers"), but D04 defined only suspend / revoke / retire.
D06 defines quarantine as a directory STATUS alongside `suspended`
(a distinct row in the §5 permits table), not a separate list.

**Trigger.** Master directory authority only, manual, with reason +
actor recorded. There is NO automatic quarantine in v1.0: no anomaly
detection exists yet that could trigger it soundly.

**Effects.** A quarantined peer's envelopes are HELD — not applied,
held rows visible to the operator, NOT dead-lettered (dead letters are
for failed delivery; a quarantine hold is a separate hold state, kept
in the receiver's `federation_inbox_received` with status `held`). Its
discovery records are not accepted. It cannot certify, register a new
manifest, or have delegations accepted while quarantined. Its directory
records are not served at all: excluded from the published record set
AND refused by direct fetch (a 404, the same shape as a missing
record), so no peer can mistake containment for an ordinary absence.

**Exit.** Master authority lifts it with reason + actor; the record
retains quarantine history (entry and exit are transitions like any
other). Lift always returns the node to `pending` — reinstatement
requires re-certification. A quarantined node cannot be suspended or
reinstated directly; it is either lifted (then re-certified) or revoked
or retired.

**Distinguished from suspended.** Suspended = trust paused pending
re-verification: the directory stops serving the node's records for new
discovery (excluded from the published set), but a direct fetch still
returns the last-known record as an explicit "suspended" answer, and
reinstatement to `certified` without re-registration is possible.
Quarantined = active containment after a trust incident: records are
NOT served for new discovery OR by direct fetch, envelopes are held
rather than refused, and reinstatement requires re-certification.
