# GreenField portable identity — design specification (GF-D02-01)

Status: **design specification** (mission §17 of
`docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md`). Reference implementation in
this package; **no runtime identity cutover**. Version `greenfield-identity/1.0`.

Sources: V2 `greenfield.protocol.identity` + handoff §5.3
(`~/workspace/user/files/MODULA_MASTER_ARCHITECTURE_V2.json`);
ADR-007 (`docs/architecture/adr/ADR-007-greenfield-sovereign-account-model.md`);
migration report `~/workspace/migration/REPORT.md` §§1–9; the in-app MX-00
glossary (`SettingsExtraPages.swift`); V3 brief EXT-007/EXT-040
(`~/workspace/migration/V3-BRIEF.md`).

## 1. Problem

Today an account is identified only by its node-local account ID (UUIDv7)
and its handle, both owned by one GreenField node. There is no way to say,
in a verifiable way, "this principal is the same person on another node",
and no way for a destination node to trust that claim. Migration needs a
stable identity that survives relocation, a signed statement of which node
is currently authoritative for it, and rules for what happens to the
human-visible handle when it moves.

## 2. Reconciliation with ADR-007

ADR-007 (Accepted, Phase 6R) says: Modula accounts are created and owned by
Greenfield; account IDs are stable opaque UUIDv7; **do not introduce a
custom DID method**; handles may change, account IDs never change; Greenfield
owns account IDs, handles, profiles, sessions, repositories.

V2 says: `principal_id` is a "stable global portable identity, distinct
from node-local `account_id`"; `account_id` "may differ after relocation";
delegation is a "signed authority pointer with version/epoch and key
lifecycle; exact schema must be certified".

These reconcile as follows:

1. The principal is a **separate identifier alongside the account ID**, not
   a replacement for it. The account ID keeps its ADR-007 meaning (stable
   within its node, never changes on handle/email/profile change). The
   principal is stable *across* nodes.
2. The principal is **not a DID**. It uses no `did:` scheme, has no DID
   document, no DID resolver, and no external registry. It is a
   Greenfield-namespaced identifier (`gf-principal:<uuidv7>`), resolved
   exclusively through signed home-node delegation pointers. ADR-007 forbids
   a custom DID *method*; this design introduces no DID method at all.
3. The account ID is **not portable** (V2). A destination issues its own
   local account ID; the delegation binds the principal to it for the
   duration of the move. Systems that key data by account ID keep working
   locally; federation keys by principal ID.
4. Greenfield still owns handles. The handle rules in §6 are an application
   of ADR-007 ("handles may change") to relocation, not a new authority.

Alternatives considered and rejected:

| Alternative | Why rejected |
|---|---|
| Reuse the account UUIDv7 as the principal | Violates V2's split: the account ID may differ after relocation, so it cannot be the stable identifier. |
| A custom DID method (`did:modula:...`) | Forbidden by ADR-007; invents identity crypto/protocol surface. |
| Hash of the account ID as principal | Opaque and unrecoverable; breaks if the account is ever re-created; gains nothing over a fresh UUIDv7. |
| An external registry / blockchain anchor | Forbidden by ADR-006; contradicts the Master/Child model (authority directory, not a ledger). |

## 3. Principal ID

Format: `gf-principal:<uuidv7>`.

- The `gf-principal:` prefix namespaces the identifier as Greenfield-owned
  and makes a principal unmistakable against a bare account ID in logs,
  envelopes, and database columns. Confusing the two is the single most
  likely federation bug; the prefix exists to make it impossible.
- The UUIDv7 core (RFC 9562) gives the same generation properties as
  account IDs: time-ordered, cryptographically random, collision-resistant.
  No new crypto is introduced.
- Minted once, at account creation, alongside the node-local account ID.
  It never changes — not on handle change, not on relocation, not on
  re-registration. (Format frozen by Andrei 2026-12-14. Minting at
  registration, the `principal_id` column and the existing-account backfill
  are M1, migration 191; see docs/architecture/greenfield-principals-m1.md.
  No delegation can be signed until a production node identity exists.)
- Validation: prefix + strict UUIDv7 shape (version nibble `7`, variant
  `8`/`9`/`a`/`b`). Anything else rejects.

## 4. Node ID

Format: `gf-node:<uuidv7>` — **candidate format**, for D01 (protocol spec)
and D04 (node bootstrap) to certify. Requirements the format must satisfy:
globally unique, stable for the life of the node, Greenfield-namespaced, and
never a bare UUID (so a node ID can never be confused with an account ID or
a principal ID). This package accepts the candidate format in delegations;
it does not mint node identities for production nodes (that is D04).

## 5. Delegation — the signed authority pointer

A delegation is the home node's signed assertion that a principal is
currently authoritative on it under a given local account ID, at a given
authority epoch. It is the credential a destination checks during migration
preflight and cutover, and the credential the migration engine's fencing
step advances (V2 workflow steps 8–9: fence source on an authority epoch,
switch authority).

### 5.1 Schema (`greenfield-identity/1.0`, schema version 1)

| Field | Type | Meaning |
|---|---|---|
| `protocol_version` | `"greenfield-identity/1.0"` | Protocol version; bump on any schema change. |
| `principal_id` | `gf-principal:<uuidv7>` | The portable principal. |
| `home_node_id` | `gf-node:<uuidv7>` | The issuing home node. |
| `account_id` | UUID | Node-local account ID. May differ after relocation. |
| `key_id` | string | The IDENTITY_DELEGATION key that signed this. |
| `key_purpose` | `"IDENTITY_DELEGATION"` | Literal; purpose is part of the signed payload. |
| `schema_version` | `1` | Document schema version. |
| `epoch` | integer ≥ 1 | Authority epoch, monotonic per principal (see §5.3). |
| `issued_at` | ISO 8601 | Issuance time. |
| `expires_at` | ISO 8601 | Expiry; lifetime ≤ 24h (see §5.2). |
| `contact_bindings` | object | Principal-bound email/phone bindings (§7). |
| `previous_delegation_hash` | hex SHA-256 or null | Hash-chain link (§5.4). |
| `signature` | base64 Ed25519 | Over the canonical JSON of the payload without `signature`. |

Signing: Ed25519 over `canonicalJsonStringify(payload)` (from
`@modula/greenfield-protocol` — the same canonicalisation the event
envelopes use). No new canonicalisation is introduced.

### 5.2 Lifetime

Maximum 24 hours (proposed, tunable by operator policy). A delegation is a
short-lived presentation credential; long-lived authority stays in the home
node's registry. The bound keeps a stolen delegation useful for at most a
day, and only until the next epoch advance or key revocation. The exact
maximum is a proposed parameter — Andrei's call if 24h is wrong.

### 5.3 Epoch semantics (and the fencing handoff)

- The home node maintains a monotonic authority epoch per principal and
  increments it on every new delegation for that principal.
- A verifier keeps the highest epoch it has seen per principal.
- A delegation with an epoch **lower** than the known epoch rejects as
  stale (replay / rollback). An **equal** epoch is the current credential
  re-presented (accept). A **higher** epoch is newer (accept; the verifier
  should record it). **Gaps are allowed** (epochs can be consumed by
  delegations the verifier never sees).
- Epoch 0 is reserved and never valid.
- Cutover handoff: the migration engine fences the source at epoch N and
  the destination accepts only the cutover epoch (V2 workflow steps 8–9,
  `authority_epoch` in the transfer contract). This package defines the
  epoch; the engine owns the fencing protocol (step 7, not this PR).

### 5.4 Hash chain

`previous_delegation_hash` is the SHA-256 (hex) of the canonical JSON of
the previous delegation for the principal (payload + signature), or null
for the first delegation. It makes silent substitution of history
detectable: a verifier holding the previous delegation can check the link.
The chain check is optional in verification (the context carries the
expected previous hash when the verifier has one).

### 5.5 Verification (fail-closed, ordered)

Checks run in this order; the first failure wins with a machine-readable
reason. There is no "valid with warnings".

1. **Shape** — object; `protocol_version`, `schema_version`,
   `key_purpose` exact; non-empty `signature`; safe-integer `epoch`;
   ISO 8601 `issued_at`/`expires_at`; `previous_delegation_hash` string
   or null. → `MALFORMED`, `EPOCH_INVALID`.
2. **Identifier formats** — principal / node / account parse.
   → `MALFORMED`.
3. **Node match** — `home_node_id` equals the key directory's node.
   → `HOME_NODE_MISMATCH`.
4. **Key resolution** — `key_id` exists in the directory.
   → `UNKNOWN_KEY`.
5. **Purpose** — key purpose is `IDENTITY_DELEGATION`. Checked BEFORE the
   signature: a cross-purpose key can never authorise an identity
   statement, even if its signature would verify. → `WRONG_KEY_PURPOSE`.
6. **Key state** — `REVOKED` rejects absolutely. `ROTATED` verifies only
   delegations issued BEFORE the rotation and observed inside the 7-day
   grace window; a delegation issued after rotation rejects as
   `KEY_SUPERSEDED`; after the grace window, `KEY_ROTATED_EXPIRED`.
7. **Signature** — Ed25519 over the canonical payload.
   → `BAD_SIGNATURE`.
8. **Time** — `issued_at` in the future → `NOT_YET_VALID`; `expires_at`
   passed → `EXPIRED`; lifetime over 24h → `TTL_EXCEEDED`.
9. **Epoch** — `< 1` → `EPOCH_INVALID`; below the known epoch →
   `EPOCH_STALE`.
10. **Contact bindings** — malformed bindings → `INVALID_CONTACT_BINDING`.
11. **Hash chain** — link mismatch → `BROKEN_CHAIN`.

**Caller rule (load-bearing):** the key directory is trust input and must
come from the authority directory (Master home-node authority directory)
or from the previously-known home node — **never from the presenter**. A
delegation verified against a directory the presenter supplied proves
nothing: an attacker node can always issue a self-consistent delegation
for any principal under its own keys. The takeover vector (VEC-12) exists
to pin this down.

**What a delegation does not prove:** it is not a bearer token, not a
session, and not proof of ownership by whoever presents it. It binds a
principal to a home node and an account; the presenter must separately
authenticate as that account on the issuing node (existing Greenfield
sessions). A stolen delegation alone moves nothing.

## 6. Handles — the answer

Handles are node-scoped and Greenfield-owned (ADR-007: handles may change).
The global identity is the principal ID, never the handle. A handle is a
human name on one node. On relocation, the destination resolves the mover's
handle at **preflight** — before consent, so the user knows before
committing whether their handle survives (V2 workflow step 2 already lists
"handle conflict" in preflight):

| Destination state | Outcome |
|---|---|
| Free and not reserved | **Preserved** — claimed unchanged. |
| Taken by another principal | **Collision** — first-come-first-served on the destination wins. The mover must choose a new handle. There is no reservation right for movers. |
| Reserved on the destination | **Reserved** — the mover must choose a new handle. |

Further rules:

- The old handle is released on the source **only after cutover
  completes** (no handle squatting during migration). It then becomes a
  redirect alias pointing at the principal for a bounded period (proposed
  90 days), so old links keep working; after expiry, old links stop
  resolving.
- The destination's reserved set is the **merge of two tables**: the
  `greenfield_reserved_identifiers` table (rows with `applies_to`
  `handle`) AND the legacy `greenfield_reserved_handles` table. A handle
  reserved in either source is reserved on the destination; callers of
  `resolveHandleOnRelocation` must merge both.
- Node qualification (`handle@node-short-name`) is a **display form** for
  disambiguating two principals with the same handle on different nodes in
  cross-node contexts. It is not a claim and not a new handle. The node
  short name is the destination node's registered short name
  (operator-chosen, validated like a handle, unique in the node registry).
- The character rule is the existing API rule (3–30 chars, lowercase,
  letters/numbers/single separators — `services/greenfield-api/src/accounts/
  handle.ts`, the runtime source of truth; this package pins the same rule
  for the federation contract. D09/M1 should extract it to a shared
  contract rather than keeping two copies).
- **The @modula.digital email address is NOT a handle** and is unaffected
  by any of this (§7). Even when a handle changes, the email address does
  not.

## 7. Contact bindings — mail/phone independence

Founder decision, 2026-12-03 (Andrei): **@modula.digital addresses and
future Modula phone numbers are independent of the user's home node —
moving between nodes must not require changing someone's email address or
telephone number. Address continuity is guaranteed.**

- A contact binding lives on the **principal**, not on the node-local
  account. It survives relocation, handle changes, and account-ID reissue.
- The home node asserts the binding in the signed delegation: the
  destination can trust the address because the home node signed it, and
  the destination **must not** require the user to change the address.
- The destination **may** require re-verification of the binding through
  its own flow before activating mail/phone features. Re-verification is
  not re-provisioning: the address stays the same.
- This covers the **address (and number) only**. The mailbox itself —
  storage, folders, messages — is a separate domain: V2 records mailbox
  migration policy as not established, and the mailbox move / re-provision
  / leave-behind decision is still open. A delegation carries address
  bindings only — never mailbox credentials, passwords, or access tokens
  (V2: never auto-transfer).
- `@modula.digital` local parts follow the handle rule at issuance
  (`username@modula.digital`); external emails follow the general pattern.
  Phone numbers are E.164.

## 8. Keys — separation and lifecycle

Four purposes, exactly one of which may sign delegations:

| Purpose | Signs | Notes |
|---|---|---|
| `NODE_IDENTITY` | Node discovery manifests; key rotation/revocation records; federation envelopes (GF-D03-01) | Long-lived trust anchor for the node's delegation keys. |
| `IDENTITY_DELEGATION` | Delegations only | Rotated on schedule and on compromise. |
| `PUBLISHER_RELEASE` | Module releases | The existing Vault/publisher signing system. |
| `SETTLEMENT` | DIMON/financial settlement (future) | Never identity. |

Lifecycle:

- **Rotation** is for hygiene. A rotation record is signed by the node's
  `NODE_IDENTITY` key and moves the old key to `ROTATED` with a rotation
  timestamp; the replacement key becomes `ACTIVE`. Delegations the old key
  signed **before** rotation keep verifying inside a 7-day grace window
  (proposed); after the window they reject. A rotated key must never sign
  new delegations.
- **Revocation** is for compromise and is **immediate and absolute**. It is
  the only correct response to a stolen key, because rotation alone does not
  protect against a compromised old key: an attacker holding it could
  backdate a delegation's `issued_at` to before the rotation and forge a
  valid signature. A revocation record is signed by the node's
  `NODE_IDENTITY` key. The `NODE_IDENTITY` key itself cannot be revoked by
  a record it signs; node decommissioning is a D04/D06 concern.
- **NODE_IDENTITY rotation is unmodeled here** (flag, not a build): there
  is no rotation function for the node identity key and revocation
  explicitly refuses it. Its lifecycle — rotation procedure, and what
  happens to the directory and resident delegations when it changes —
  belongs to D04 (second node bootstrap) and D06 (authority directory).
- Key descriptors carry `keyId`, `purpose`, `algorithm` (`Ed25519`),
  SPKI DER public key (base64), validity window, state, and rotation
  lineage. Rotation/revocation application is a pure function over the key
  directory (input never mutated; a bad record throws and applies nothing).

## 9. Threat model and vectors

The catalogue in `src/vectors.ts` (24 vectors) is the executable form of
this section; `test/identity-vectors.test.mjs` runs every vector. Summary:

| Vector | Threat | Expected |
|---|---|---|
| VEC-01 | Positive control | accept |
| VEC-02 | Compromised home-node key (revoked) | reject `KEY_REVOKED` |
| VEC-03 | Replayed delegation (old epoch) | reject `EPOCH_STALE` |
| VEC-04 | Epoch rollback | reject `EPOCH_STALE` |
| VEC-05 | Handle collision (second claim) | reject (collision outcome) |
| VEC-06a/b/c | Rotation grace accept / grace expired / post-rotation signing | accept / reject `KEY_ROTATED_EXPIRED` / reject `KEY_SUPERSEDED` |
| VEC-07/08/18 | Cross-purpose keys (publisher / node-identity / settlement) | reject `WRONG_KEY_PURPOSE` |
| VEC-09 | Tampered payload | reject `BAD_SIGNATURE` |
| VEC-10 | Expired delegation | reject `EXPIRED` |
| VEC-11 | Wrong home node | reject `HOME_NODE_MISMATCH` |
| VEC-12 | Takeover attempt (attacker key unknown to victim node) | reject `UNKNOWN_KEY` |
| VEC-13 | Future-dated delegation | reject `NOT_YET_VALID` |
| VEC-14 | Lifetime over 24h | reject `TTL_EXCEEDED` |
| VEC-15/16 | Handle preserved / handle reserved | accept / reject (reserved outcome) |
| VEC-17 | Revocation immediate, inside TTL | reject `KEY_REVOKED` |
| VEC-19 | Broken hash chain | reject `BROKEN_CHAIN` |
| VEC-20 | Malformed delegation | reject `MALFORMED` |
| VEC-21 | Invalid epoch (0) | reject `EPOCH_INVALID` |
| VEC-22 | Malformed contact binding | reject `INVALID_CONTACT_BINDING` |

Out of scope for these vectors (owned by later missions): network attacks
on discovery (D01/D05), the Master authority directory itself (D06),
two-node delivery and replay at the transport layer (D05), and the
migration engine's fencing/cutover (step 7).

## 10. Interoperability

- **V2 envelopes**: delegation fields reuse V2's proposed envelope
  vocabulary (`protocol_version`, `principal_id`, `origin_node_id` →
  `home_node_id`, `digest`, `signature`, `expiry`). The delegation is the
  identity analogue of the federation event envelope; D01 certifies the
  shared envelope.
- **Transfer contract**: the delegation's `epoch` is the same authority
  epoch as V2's `migration.proposed_transfer_contract.authority_epoch`.
- **D01 (protocol spec)**: certifies the node ID format, the shared
  envelope, and canonical JSON + signature rules. This package proposes;
  D01 certifies. If D01 changes the node ID format, the delegation's
  `home_node_id` validation follows it.
- **D03 (signed outbox)**: reuses the delegation's key directory and
  canonical signing pattern for federation event signing.
- **D04 (second node)**: mints real node IDs and publishes key directories;
  first live consumer of this package's verification.
- **D09/M1**: principal minting at registration, the `principal_id` column,
  key-directory publication, and extracting the handle rule to a shared
  contract.
- **MX stages**: this design is the D02 gate for MX-02 (Testnet), which
  additionally requires D03, D05–D09, two independent nodes, and these
  adversarial tests.

## 11. Open questions (for Andrei)

1. **Max delegation TTL**: 24h is proposed. Shorter (e.g. 1h) tightens the
   theft window but means more re-issuance traffic; longer weakens it.
   Tunable by operator policy — is 24h right?
2. **Rotation grace window**: 7 days is proposed. Shorter is safer;
   longer is more forgiving of slow verifiers.
3. **Handle redirect alias lifetime**: 90 days is proposed. Longer keeps
   old links working; shorter frees names faster.
4. **Principal minting** — ANSWERED 2026-12-14: at registration alongside
   the account, and existing accounts get principals from the safe M1
   backfill (expand-only nullable unique column, in-app UUIDv7 mints,
   idempotent locked batches, tombstone on deletion, NOT NULL later).
5. **Node short-name registry**: qualification (`handle@node`) needs a
   registry of short names and a uniqueness rule. Master-registry concern
   (D06) — noted, not designed here.
6. **The exact principal format** — FROZEN by Andrei 2026-12-14:
   `gf-principal:<uuidv7>`. M1 mints the first real principals in exactly
   this format; it does not change.
