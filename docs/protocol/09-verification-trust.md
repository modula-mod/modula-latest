# 09 — Verification & Trust (GF-D06-01)

Status: proposed design specification (GF-D06-01, Child C). This document
closes three decisions D05 explicitly deferred and one D04 left
unspecified, with the reasons written down instead of assumed:

- the mTLS question (D05-1, D01 `04-transport.md` "mutual TLS or
  equivalent") — §1, AC5;
- the revocation push channel (D05-9, D04 §6) — §2, AC4;
- the envelope v1.1 question (D05-2, D05-3, D03-OPEN-2) — §3, AC6;
- quarantine semantics (V3 threat model, D04 §5 has no quarantine row) —
  §4, AC7.

The decisions section (§5) records all fourteen D06 open questions
(U1–U14) as closed, each with its reason, in a form suitable for the PR
body. The five reversible items are flagged there for Andrei's review.

Sources: D01 `docs/protocol/03-envelope.md` (envelope `gf-fed-1.0`, ten
fields, eight verification steps) and `04-transport.md` (peer security
properties); D02 `packages/greenfield-identity/` (key purposes, 7-day
rotation grace); D03 envelope + replay (`packages/greenfield-federation/`);
D04 `docs/node/04-node-directory.md` (§5 trust levels + certification
checklist, §6 revocation propagation) and `05-lifecycle.md` (suspension /
revocation grounds, reinstatement, retirement gate, tombstone); D05
`packages/greenfield-federation-delivery/` (D05-1–D05-12) and
`docs/protocol/08-delivery.md`; `services/greenfield-api/src/federation/
peer-post.ts` (the peer POST adapter); `services/greenfield-api/src/
security/ssrf.ts` (`safeFetch`, `assertSafeHttpsUrl`).

## 1. mTLS, or the written equivalence (D05-1, AC5)

### 1.1 Decision

**Signatures-only. No mTLS build in v1.0.** The equivalence argument
below is the AC5 proof: written down and reviewed, not asserted in
passing. mTLS is a named follow-up (§6), not a silent omission.

### 1.2 What D01 requires

D01 `04-transport.md` requires, for peer connections: "TLS on every peer
connection, with peer authentication (mutual TLS **or equivalent**).
Anonymous peer connections are rejected." It also requires nonce / replay
prevention at the transport layer in addition to envelope-level replay
rejection, key rotation and revocation with a published overlap window,
quotas enforced before expensive work, SSRF safeguards, retry with
backoff and dead letters, signed acknowledgements, and schema / privacy
validation before application. The requirement is a set of properties,
not a specific handshake.

### 1.3 The equivalence, property by property

**Peer authentication.** Every byte that changes state on a peer is
signed by the origin node's NODE_IDENTITY key, and the verifier
authenticates that key through the D04 trust chain, not through the
connection:

1. The Master trust roots (published by the Master operator; U7/U14)
   authenticate the signed directory document. A record set with a bad
   Master signature is rejected wholesale — never partially trusted.
2. The signed directory record names the node's current manifest digest
   (`sha256:<hex>`).
3. The manifest verifies against that digest (all ten D04 §5 steps in
   order), and the manifest carries the node's key directory.
4. The envelope signature verifies against the origin node's published
   NODE_IDENTITY key from that directory (`verifyEnvelope`, D01 steps
   1–6); the payload binding verifies against the same key
   (`verifyDeliveryFrame`, D05-2); the ack verifies against the
   receiver's key (`verifyAck`, D05-5).

A peer that cannot present a key the directory vouches for is not an
anonymous peer that gets through — it is a peer whose envelopes fail
verification at step 5 and are rejected before application. The
authentication is end-to-end (signer → event) rather than hop-to-hop
(connection → connection): it survives transport termination, and no
intermediary can re-sign an event in another node's name. That is the
property mTLS's client certificates provide, delivered at the
application layer over the same `api_base_url` the directory vouches
for.

**Confidentiality and endpoint authentication.** These still come from
TLS: the production peer POST adapter (`peer-post.ts`) enforces HTTPS
on every non-local-proof connection via `assertSafeHttpsUrl` before any
fetch, with no redirects (`maxRedirects: 0`) and a capped response. The
equivalence argument is about *peer authentication*, not about dropping
TLS. No peer connection in v1.0 is plaintext except the loopback
exception in §1.5.

**Integrity.** The envelope digest is recomputed from the canonical
JSON and compared before the signature is checked; a digest match with
a signature failure is a rejection, not a warning (D01 §"Signature").
The payload is bound separately: `payload_digest` (SHA-256 of the
canonical payload JSON) plus `payload_signature` (Ed25519 over canonical
`{event_id, payload_digest}`), recomputed and verified before
application; a tampered payload is `PAYLOAD_DIGEST_MISMATCH`, a
tampered digest is `PAYLOAD_SIGNATURE_INVALID` (D05-2). Acks are
signed over the canonical unsigned ack and the sender verifies the
event / receiver / nonce binding before marking the envelope `acked`.

**Replay protection (two layers, as D01 requires).** Transport layer:
a 128-bit random base64url nonce per POST, sent as the
`x-greenfield-nonce` header and the frame's `transport_nonce` field,
recorded durably in `federation_transport_nonces` (48h retention) and
rejected on reuse with `TRANSPORT_NONCE_REPLAY` *before* envelope
verification (D05-6). Envelope layer: `event_id` dedup (one `event_id`
is never applied twice), per-aggregate `sequence_or_clock` (gaps pause
application, never skip), and expiry (an envelope past `expiry` is
rejected even if its signature verifies). A replayed POST with a fresh
nonce but the same envelope is still caught by envelope-level
`EVENT_REPLAY`.

**Origin binding.** The envelope carries no key id, so the verifier
resolves the key from the origin node's directory-vouched manifest and
proves purpose before reporting a signature failure: a signature made
by a wrong-purpose key is `WRONG_KEY_PURPOSE`, not `BAD_SIGNATURE`
(D02 purpose-first rule, `keyMaySignFederationEnvelope`: only an
ACTIVE NODE_IDENTITY key may sign). A revoked node key verifies
nothing (`KEY_REVOKED`); a rotated key verifies only inside the 7-day
grace (`KEY_ROTATED_EXPIRED` after overlap, D05-4). The discovery
record must agree with the directory record (home-node match and
manifest-digest match, D04 §3), so an envelope whose origin key is
unknown, revoked, or mismatched to the discovery record is never
accepted — exactly the D01 must-never.

**Rotation and revocation.** Node keys rotate on a published schedule
with a 7-day overlap window (D02/D04); revocation is published by the
Master and propagates on the pull-based 24h bound (§2). Receivers
accept the previous key during the overlap window and no longer.

**Quotas before expensive work.** Receiver token bucket (10/s, burst
20, proposed — see U9) and the frame-bytes cap are enforced before
signature verification (D05-7); an oversized envelope and a flooding
peer are refused cheaply.

### 1.4 What the equivalence does NOT provide (honest limits)

- **No transport-layer client authentication.** A peer that fails
  application-layer verification is rejected, but only after the frame
  has been received and parsed. mTLS would reject an unauthenticated
  peer at the handshake, before any application bytes are processed.
  The quota / size checks (§1.3) bound the cost of that exposure, but
  they are not the same as a handshake rejection.
- **No defence in depth if the application verifier is bypassed.**
  The equivalence rests entirely on `verifyDeliveryFrame` /
  `verifyEnvelope` running correctly on every frame. A bug that skips
  verification would be caught by nothing at the transport layer.
- **No per-connection identity for logging / rate-limiting below the
  application layer.** Quotas are keyed on the authenticated node id
  after resolution, not on a TLS client identity.

These limits are why mTLS stays a named follow-up (§6) rather than a
rejected idea: the equivalence is sufficient for v1.0 because every
peer connection is already authenticated end-to-end by signatures, and
building mTLS now would require a peer-CA issuance ceremony (adjacent
to the Master key ceremony, U7) with rotation / expiry handling, for
properties the signature layer already delivers where it matters —
on the events themselves.

### 1.5 The `local_proof` loopback exception

The exception is an **explicit code path, never a hole in `safeFetch`**:

- `createSafePeerPost` (`services/greenfield-api/src/federation/
  peer-post.ts`) branches on `peer.localProof`. The local-proof branch
  allows `http://127.0.0.1:<port>` or `http://localhost:<port>` only,
  re-checks the parsed hostname, and uses plain `fetch` with
  `redirect: 'manual'`.
- `safeFetch` itself is never called with a loopback URL. The
  production branch calls `assertSafeHttpsUrl` first, which throws
  before any fetch for private / loopback targets.
- `localProof` is true only when the peer's manifest verifies with
  `local_proof: true` and a null `tls_fingerprint` (`verifyManifest` in
  `packages/greenfield-federation-delivery/src/peer.ts`); a loopback
  `api_base_url` without `local_proof` is `MALFORMED`, and a
  `local_proof` manifest with a non-null `tls_fingerprint` is
  `MALFORMED`. The manifest is the node operator's signed claim, and
  its digest is vouched for by the Master-signed directory record —
  loopback is not something a peer can claim for another node.

**A certified node may never use loopback.** In v1.0 this rule lives
at the directory, not in the transport: D04 §5 certification checklist
item 3 requires "a publicly trusted certificate whose SPKI fingerprint
matches the manifest's `tls_fingerprint`", and states plainly that
"loopback-only nodes (local proof) can never pass this item and can
never be certified". The Master operator must never certify a
`local_proof` manifest, and D06's certification path enforces it.

Residual gap, recorded honestly: `resolvePeer` trusts the directory
record — it returns `localProof: true` for a resolved peer whose
manifest carries `local_proof`, even when the record says `certified`
(the D05 two-node proof fixture does exactly this on purpose, so the
proof can run on loopback). If the directory wrongly certified a
`local_proof` manifest, the transport would loopback-deliver to it;
no code in `resolvePeer` or `peer-post.ts` cross-checks
certified-against-local-proof. A `resolvePeer`-level guard (reject a
`certified` record whose manifest carries `local_proof`) is a named
hardening follow-up for the next transport mission; it is not claimed
as present in v1.0. A `local_proof` peer may never be treated as
certified by any *other* consumer: only a `certified` record with
trust level `certified` opens writes (`PEER_NOT_TRUSTED` otherwise),
and a `local_proof` manifest can never satisfy checklist item 3.

### 1.6 mTLS as a named follow-up

Build mTLS when one of these becomes true: an operator requires
transport-layer client authentication (e.g. a deployment where the
application verifier cannot be the only gate), or a security review
finds the §1.4 limits unacceptable for a production peer. The build
must answer, before it starts: who issues peer certificates (the
directory? the operator? a per-node CA?), how the certificate binds to
the manifest's `tls_fingerprint`, certificate rotation and expiry
handling, what a peer that cannot present a client certificate gets
(refused outright — degraded-to-signatures-only is not an option once
mTLS is the policy), and how the §1.5 loopback exception survives
(a certified node still never uses loopback; a `local_proof` peer has
no public TLS).

## 2. Revocation: pull re-affirmed as the v1.0 answer (D05-9, AC4)

### 2.1 Decision

**Pull-based 24h bound is the v1.0 answer, re-affirmed with reasons.
The push channel is not built in D06.** It is a named follow-up (§6),
not a silent assumption and not a third reassignment.

### 2.2 The handoff chain, recorded not reassigned

- D04 §6 said "the push channel is D05 work" (and "there is NO push
  channel in v1.0").
- D05-9 deferred it to D06 as a named follow-up, with the pull-based
  24h bound as the v1.0 answer.
- D06 closes it as **"pull, re-affirmed"** and names the next owner:
  a later mission, scoped when it is needed — not D07 by default.
  The follow-up names the mission when it is scoped; this document
  does not pre-assign it.

### 2.3 Reasons

(a) **The 24h bound is already the D04 contract (§6) and the D05
proof exercises it.** Directory records carry `record_expires_at`
(≤ 24h after issue); peers MUST re-fetch the directory record before
accepting authority-changing events (cutover, delegation acceptance,
fencing); for routine reads a cached record within its TTL is
acceptable. Propagation delay bound: record TTL (24h) + the peer's
re-check interval. A revocation is therefore visible to every
conformant peer within 24h of publication, and immediately to any
peer that re-checks.

(b) **A push channel is a second transport system.** It would need
store-and-forward (what happens to a peer that is offline at
publication time, and for how long events are held), ordering
(sequence numbers or last-write-wins with what clock — and what
happens when push and pull disagree), replay / dedup, and its own
authentication of push messages. Building that inside D06 would
roughly double the build for a bound the pull model already states
honestly.

(c) **The §4 Master-outage rule is what keeps the 24h wait safe.**
D06-SCOPE §4 / D04 §6: a peer that cannot reach the directory fails
closed for writes (it does not accept authority-changing events on a
stale record); reads may use a cached record within its TTL; past
expiry, reads of that node's data must also stop (the node may have
been revoked). The worst case is a bounded 24h window in which a
revoked peer's *cached* trust still looks valid — and during that
window no new authority-changing event from it can be accepted on a
stale record, because the re-fetch rule forces a fresh check exactly
where authority changes. D06 proves that rule in code (AC10); the
pull re-affirmation depends on it.

### 2.4 What the bound is, exactly

- Revocation published by the directory → visible to a conformant
  peer within **24h** (record TTL + re-check interval), immediately to
  any peer that re-checks.
- A peer that misses the publication still converges by pull within
  the bound: the next re-fetch (forced before any authority-changing
  event, and at latest at record expiry) surfaces the revocation.
- The bound is proved by the two-node re-check test (AC4): revoke in
  the directory, show a peer re-fetching before an authority-changing
  event refuses it, and show the 24h expiry is the worst case. The
  re-check rule, not a push, is the proof.

### 2.5 Trigger conditions for the follow-up

Build the push channel when either becomes true:

1. a mission needs **sub-24h revocation** (a stated requirement, not
   a preference — e.g. a compliance or safety case that cannot
   tolerate a 24h window); or
2. **measured evidence the 24h bound is breached in practice**
   (peers observed accepting authority-changing events on records
   past expiry, or re-check intervals measured longer than the bound
   assumes).

Until then, pull stays the answer and the bound stays 24h.

## 3. Envelope v1.1: UNCHANGED (D05-2, D05-3, D03-OPEN-2, AC6)

### 3.1 Decision

**`gf-fed-1.0` stays. Neither `payload_digest` is folded into the
envelope nor `issued_at` added.** The envelope is ten fields, exactly
as D01 specified, and the D01 vectors are unchanged — verified as
before, never silently rewritten.

### 3.2 Why `payload_digest` is NOT folded in

D05-2's detached `payload_digest` + `payload_signature` in the frame
already closes D03-OPEN-1: the binding is computed at signing time
(`FederationDeliveryStore.bindPayload()` runs in the same transaction
as `signAndStore`, when the private key is present), stored on the
envelope row so the delivery worker never holds a private key, and the
receiver recomputes the digest and verifies the signature *before*
application. Folding the digest into the envelope fields would buy no
new security — the same key signs the same binding either way — and
would cost a flag day: every sender, receiver, vector and schema
would change at once, and the D01 vectors would have to be updated or
versioned. The frame is the right place for the binding because the
payload is not part of the signed event: the envelope signs the event,
the frame binds the payload to the event, and the two signatures are
verified together by `verifyDeliveryFrame`.

### 3.3 Why `issued_at` is NOT added

Adding `issued_at` would introduce clock-skew failure modes (peers
with divergent clocks rejecting each other's envelopes, or accepting
envelopes from the future) and key-validity-window enforcement that no
mission currently needs. D03-OPEN-2 — no `issued_at` on the envelope,
so key validity windows (`validFrom` / `validUntil`) are
unenforceable — is precisely that enforcement, and no consumer
enforces key validity windows today: v1.0 enforcement is state-only
(ACTIVE / ROTATED-in-grace / REVOKED), as D03 left it and D05-3
recorded. The envelope's `expiry` already bounds an envelope's
lifetime (24h TTL, `FEDERATION_ENVELOPE_TTL_MS`); `issued_at` would
add a second clock without a consumer. The verifier says so in code:
`verifyEnvelope` in `packages/greenfield-federation/src/envelope.ts`
carries the note "the envelope carries no issued_at, so key validity
windows cannot be enforced here — only key state".

**D03-OPEN-2 stays open, with a named owner: the next envelope
mission (D07 or a dedicated envelope mission).** It is not closed by
this decision; it is carried forward explicitly, with the owner named
so it cannot be silently dropped again.

### 3.4 The transition rule, recorded for when 1.1 is ever adopted

When a future mission does adopt `gf-fed-1.1` (folding
`payload_digest`, adding `issued_at`, or both), the transition is:

1. **Dual verification during a declared transition.** Receivers
   accept both `gf-fed-1.0` and `gf-fed-1.1` envelopes; each version
   verifies under its own rules (1.0: ten fields, detached payload
   binding; 1.1: the new fields, whatever the adopting mission
   specifies). The transition period and its length are declared by
   the adopting mission, not assumed.
2. **Cutover declared by the Master operator.** The Master operator
   declares the cutover date; after it, `gf-fed-1.0` envelopes are
   rejected with the named reason `UNSUPPORTED_VERSION` (the reason
   `verifyEnvelope` already returns for an unsupported
   `protocol_version`).
3. **Vectors versioned, never silently rewritten.** The D01 vectors
   stay as the 1.0 reference set; a 1.1 vector set is added alongside
   them (new names, new recorded canonical JSON / digest / signature),
   and the 1.0 vectors keep verifying until the cutover. No vector is
   edited in place to match a new envelope shape.

### 3.5 Proof (AC6)

- The recorded decision above.
- `packages/greenfield-federation-delivery/test/
  envelope-v1-unchanged.test.mjs`: asserts the envelope built by the
  live code has exactly the ten D01 fields (and no `payload_digest`,
  no `issued_at`), asserts an eleventh field is `MALFORMED`, and
  re-verifies the D01 vectors (`docs/protocol/vectors/d01-vectors.json`)
  as before — canonical JSON, digest and Ed25519 signature recompute
  exactly per vector, including the key-order, private, expired and
  tampered cases. The test reads the committed vectors file; it does
  not rewrite any D01 vector.

## 4. Quarantine semantics (AC7)

D04 defines suspend / revoke / retire but never quarantine. V3's D06
purpose and the threat model both name it ("quarantine or revoke
peers"). D06 defines it as follows.

### 4.1 Quarantine is a directory STATUS

Quarantine is a directory status alongside `suspended` — a distinct
row in the D04 §5 permits table, not a separate list. The directory
record gains the quarantine fields (set / cleared with the transition,
history retained — see §4.4); the record's `status` value is
`quarantined` while it applies.

Proposed row for the D04 §5 permits table (Child A adds it to the
table; this document fixes its content):

| Trust level | Status | Permits |
|---|---|---|
| (quarantined) | `quarantined` | Contained: the directory stops serving its records for new discovery; peers must not accept its discovery records, delegations, or authority-changing events; its envelopes are HELD (see §4.3), not applied; it cannot certify, register a new manifest, or have delegations accepted while quarantined. Exit requires Master action + re-certification (see §4.4). |

### 4.2 Trigger

**Master directory authority only, manual, with reason + actor
recorded.** No automatic quarantine in v1.0: no anomaly detection
exists yet that could trigger it soundly, and an automatic trigger
that fires wrongly would contain a healthy peer with no human in the
loop. A peer or a node operator may *report* a concern to the Master
operator; the directory authority executes the quarantine. The
triggering record carries: timestamp, reason, and the acting Master
operator (actor).

### 4.3 Effects

- **Envelopes HELD, not dead-lettered.** A quarantined peer's
  envelopes are held (not applied; held rows visible to the operator
  for inspection). They are NOT dead-lettered: dead letters are for
  failed delivery (`federation_dead_letters`, D05-11 — a sender-side
  store for envelopes that repeatedly fail validation or application),
  and a quarantine hold is a separate hold state. Conflating the two
  would lose the distinction between "this delivery failed" and "this
  peer is contained pending a decision" — and would let held envelopes
  be pruned by the 30-day dead-letter retention as if they were
  failures. Held envelopes are released or refused explicitly when the
  quarantine exits (see §4.4); they are never silently applied on
  exit.
- **Discovery records not accepted.** Peers must not accept a
  quarantined peer's discovery records, delegations, or
  authority-changing events while it is quarantined — the same refusal
  as for a suspended peer, applied to a different status.
- **Cannot certify, register, or delegate.** A quarantined peer cannot
  certify, register a new manifest, or have delegations accepted while
  quarantined. A manifest re-issue submitted during quarantine is
  refused (not queued).
- **Directory stops serving its records for new discovery.** Existing
  cached records expire within their 24h TTL, as with suspension.

### 4.4 Exit

**Master authority lifts it with reason + actor; the record retains
quarantine history.** Exit requires re-certification: unlike
suspension, where reinstatement to `certified` without
re-registration is possible, a quarantined peer returns to
`certified` only after passing the §5 certification checklist again
(quarantine follows a trust incident, so trust is re-earned, not
resumed). The exit record carries timestamp, reason, actor, and the
disposition of held envelopes (released / refused). The record retains
the full quarantine history — entry and exit, with reasons and actors
— so a peer's containment history is auditable and a repeat incident
is visible.

### 4.5 Quarantine vs suspended (the distinction)

| | Suspended | Quarantined |
|---|---|---|
| Meaning | Trust paused pending re-verification | Active containment after a trust incident |
| Records served | Last-known records still served (stops serving for *new* discovery) | Records NOT served for new discovery |
| Envelopes | Refused per the delivery gate | HELD (separate hold state, operator-visible) |
| Exit | Reinstatement to `certified` (or `pending` if re-certification is required), with recorded reason | Master lift with reason + actor, **re-certification required** |
| History | Suspension reason recorded, cleared on reinstatement | Full quarantine history retained on the record |

Suspension is "pause and check"; quarantine is "contain and
re-earn". A peer that is merely suspected (unconfirmed compromise
report, protocol violation under investigation) is suspended first
(D04 §5 grounds); quarantine is for a confirmed trust incident where
the peer's envelopes must be held for inspection rather than refused
outright.

## 5. DECISIONS (U1–U14 closed — for the PR body)

Each decision below is closed with its reason. The five reversible
items are flagged **[REVERSIBLE — for Andrei's review]**.

- **U1 — D05 interfaces: RESOLVED, no change.** D05-owned files are
  byte-identical between PR #339 head `a3930b0c` and main `44e5e1d8`
  (verified fact), so D06-SCOPE §6 stands against the merged D05.
- **U2 — Directory-document envelope: FORMALISE AS-IS.**
  `greenfield-directory-document/1.0` is formalised unchanged
  (records, `issued_at`, `expires_at` ≤ 24h, digest, signature —
  exactly D05's provisional definition). Provisional documents ARE
  1.0 (no field changes, so no migration); future versions bump minor
  for additive fields only, major for breaking changes; readers accept
  1.0 indefinitely. No document sequence number in v1.0 — push is not
  built (U3), so ordering via `issued_at` + digest chain is
  sufficient. Reason: the envelope already works in the D05 proof;
  changing fields now buys nothing and forces a reader-migration rule
  for zero benefit.
- **U3 — Revocation push channel: RE-AFFIRM PULL as the v1.0 answer.
  [REVERSIBLE — for Andrei's review]** Pull-based 24h bound is the
  v1.0 answer, re-affirmed with reasons (§2); the push channel is a
  named follow-up for a later mission, not built here. Reasons: the
  24h bound is already the D04 contract (§6) and the D05 proof
  exercises it; a push channel needs store-and-forward, ordering,
  offline-peer semantics and push/pull disagreement rules — a second
  transport system that would roughly double this build; the §4
  Master-outage rule (writes fail closed on stale records, reads stop
  past expiry) is what keeps the 24h wait safe, and D06 proves that
  rule in code (AC10). Handoff chain recorded (§2.2), not reassigned
  again. Alternative: build the push channel now — buys sub-24h
  revocation, roughly doubles the build.
- **U4 — mTLS: WRITTEN EQUIVALENCE ARGUMENT, not an mTLS build.
  [REVERSIBLE — for Andrei's review]** Keep signatures-only; the
  equivalence argument is written and reviewed (§1). D01 requires
  "mutual TLS or equivalent"; D05's Ed25519 envelope / ack / payload
  signatures + the D04 trust chain provide peer authentication,
  integrity, replay protection and origin binding at the application
  layer — the same properties mTLS provides at the transport layer,
  over the same `api_base_url` the directory vouches for. Building
  mTLS now would require a peer-CA issuance ceremony (adjacent to U7)
  with rotation / expiry handling, for a v1.0 in which every peer
  connection is already authenticated end-to-end by signatures. The
  `local_proof` loopback exception survives as an explicit code path
  (never a hole in `safeFetch`); a certified node may never use
  loopback. Alternative: build mTLS now — peer-CA ceremony +
  transport auth, with the §1.4 limits removed.
- **U5 — Envelope v1.1: UNCHANGED. [REVERSIBLE — for Andrei's
  review]** `gf-fed-1.0` stays; neither `payload_digest` is folded in
  nor `issued_at` added (§3). Reasons: D05-2's detached
  `payload_digest` + `payload_signature` already closes D03-OPEN-1
  and the receiver verifies the payload before application — folding
  buys no new security, only a flag day; `issued_at` would introduce
  clock-skew failure modes and key-validity-window enforcement
  (D03-OPEN-2) that no mission currently needs; either change forces
  the D01 vectors to be updated / versioned and dual-version
  verification proved, for no measured benefit. D03-OPEN-2 stays open
  with a named owner: the next envelope mission (D07 or a dedicated
  envelope mission). Transition rule recorded (§3.4). Alternative:
  fold `payload_digest` and/or add `issued_at` — closes D03-OPEN-2,
  forces a vector update + dual-version proof.
- **U6 — Quarantine semantics: DEFINED as a directory status (§4).**
  Status alongside `suspended` (distinct row in the D04 §5 permits
  table). Trigger: Master directory authority only, manual, with
  reason + actor. No automatic quarantine in v1.0 (no anomaly
  detection exists yet to trigger it soundly). Effects: a quarantined
  peer's envelopes are HELD (not applied; held rows visible to the
  operator; NOT dead-lettered); its discovery records are not
  accepted; it cannot certify, register a new manifest, or have
  delegations accepted while quarantined. Exit: Master authority lifts
  it with reason + actor; the record retains quarantine history.
  Distinguished from suspended: suspended = trust paused pending
  re-verification (reinstatement to `certified` without re-registration
  is possible); quarantined = active containment after a trust
  incident (records NOT served for new discovery; reinstatement
  requires re-certification).
- **U7 — Master key rotation + trust-root publication: DEFINED.**
  Test keys only in the proof, generated per proof run; the production
  Master key never appears in the repo or in proof fixtures. Rotation
  publication: the new trust roots are published as a Master-signed
  trust-root document, and the rollover statement itself is signed by
  the OLD key naming the new key (so a peer that trusts the old roots
  can verify the new ones — no untrusted channel in the loop).
  Overlap / grace window: 7 days, matching the NODE_IDENTITY rotation
  grace (D02/D04). Records signed by the old key verify inside the
  window; after the window they are rejected. A peer that misses a
  rotation fails closed; recovery is re-fetching the trust roots via
  the operator out-of-band channel (U14).
- **U8 — NODE_IDENTITY rotation ceremony: DEFINED.** The rotation
  record is signed by the OLD key (per D04 §6) and published BY THE
  NODE to the directory: the directory verifies the old-key signature
  + proof-of-possession of the new key, then updates the record and
  emits the re-key event. Senders learn the rotation via directory
  re-fetch only (no push event — consistent with U3); D05-4
  delivery-side behaviour is preserved (re-resolve per batch, old key
  verifies inside the 7-day grace, new key learned via manifest
  re-issue + directory re-fetch, `KEY_ROTATED_EXPIRED` after overlap).
  Compromise → DECOMMISSION with a NEW `node_id`; a rotation never
  answers a compromise.
- **U9 — Quota / retry measurement: DEFINED (method + what counts as
  proof). [REVERSIBLE — for Andrei's review]** Load harness: 3 peer
  nodes, 60s sustained send at the proposed rates (10/s per peer),
  measuring actual accepted / refused / latency; plus a burst test (20
  in 1s) and a flood test (10× rate from one peer). The measured
  results go in the proof, not in a comment. If measurement
  contradicts the proposals, the numbers change WITH the evidence and
  the change is recorded — the numbers are the builder's call with
  evidence, not Andrei's. (If the harness cannot run three real peer
  processes in the proof environment, the fallback is two processes +
  one simulated peer against the same durable store, stated in the
  proof — not silently substituted.) Andrei may want different load
  or duration.
- **U10 — Durable quota store: DEFINED.** Postgres table in the proof
  DDL (D03-5 pattern: proof DDL ships in the new package, M2 adopts;
  atlas classification first). Atomic claim via a single conditional
  statement (no double-spend of the budget across processes). Failure
  mode when the store is down: FAIL CLOSED (refusing delivery is safe;
  fail-open would let a flooding peer through). Retention bounded:
  buckets expire after 24h inactivity, swept by a reaper in the same
  pattern as the nonce store. Transport nonces
  (`federation_transport_nonces`, 48h retention) stay in their
  existing table — NOT moved into the quota store (avoids scope creep;
  consolidation is a named follow-up).
- **U11 — Registration endpoint abuse: DEFINED.
  [REVERSIBLE — for Andrei's review]** Proof-of-possession mandatory
  (AC2). Rate limit: max 10 submissions per operator identity per
  hour (PROPOSED number, enforced in the endpoint, documented as
  proposed-not-measured). Short-name hold: 7 days, NON-renewable (a
  `pending` registration that lapses releases the name;
  re-registration starts a fresh hold). Pending-record cap: max 1,000
  `pending` records directory-wide (PROPOSED), oldest lapse first, so
  a flood cannot exhaust the directory. Anti-enumeration: the endpoint
  returns the same response shape for existing / missing names and
  reveals nothing about other operators' manifests via error text.
  Both numbers are PROPOSED and adjustable without code changes if
  made configurable.
- **U12 — Verification-service enforcement: DEFINED.** Single choke
  point: `verifyBeforeAuthorityEvent()` in the delivery path, called
  by every authority-changing event handler. Authority-changing events
  = the D04 list (cutover, delegation acceptance, fencing). The fresh
  record's digest is logged with the decision (audit row). Fail closed
  on an unreachable directory (writes). Reads follow §4 (cached within
  TTL; stop past expiry). The rule is enforced in code, not only in a
  doc.
- **U13 — Retirement gate: DEFINED (with a verification step).** The
  directory knows via a signed account-authority attestation the node
  submits with its retirement request: the node attests the set of
  authoritative accounts it holds; the directory verifies the
  attestation signature and checks it against its own ledger of
  account-home assignments. A false empty attestation is a protocol
  violation leading to suspension. Emergency plan: approved by the
  Master operator (the v1.0 Master authority); "approved" = an
  emergency-plan record signed by the Master operator, referenced by
  id in the retirement record. If no account-home ledger exists in
  the merged code, the gate is: retirement refused unless the node
  attests zero accounts AND the operator confirms via an out-of-band
  check recorded in the retirement record. Either way the gate is a
  check, not a checkbox.
- **U14 — Trust-root bootstrapping for a new peer: DEFINED.**
  Out-of-band in v1.0 (operator channel — the same answer D04 gave for
  the registration submission it replaced). The in-band ceremony is a
  named follow-up. The bootstrapping problem is named explicitly: the
  first roots come from the operator, rotations come via the
  old-key-signed rollover (U7); a peer with no roots trusts nothing
  until the operator hands it the first set.

## 6. Named follow-ups (not built here, not dropped)

| Follow-up | Trigger | Owner |
|---|---|---|
| Revocation push channel (§2) | A mission needs sub-24h revocation, or measured evidence the 24h bound is breached in practice | A later mission, named when scoped (not D07 by default) |
| mTLS for peer connections (§1) | An operator requires transport-layer client auth, or a security review finds the §1.4 limits unacceptable | Same later mission as the push channel, or sooner if required |
| Envelope `gf-fed-1.1` / D03-OPEN-2 (§3) | A mission needs `payload_digest` folded in, `issued_at`, or key-validity-window enforcement | The next envelope mission (D07 or a dedicated envelope mission) |
| `resolvePeer`-level certified-vs-local-proof guard (§1.5) | Next transport mission (hardening) | Next transport mission |
| Quarantine automation (§4.2) | Anomaly detection exists that can trigger soundly | A later mission, when detection exists |
| Directory-document sequence number (U2) | Push channel built (ordering needs it) | The push-channel mission |
| Nonce-store / quota-store consolidation (U10) | A mission wants one store | A later mission |
| In-band trust-root ceremony (U14) | A mission needs operator-free bootstrapping | A later mission |

## 7. What this document does not decide

- The directory runtime service, registration endpoint, lifecycle
  transitions, Master key ceremony, quota store, measurement harness,
  verification-service choke point and Master-outage proof are Child A
  / Child B work; this document records their decisions (U1–U14) but
  does not implement them.
- The D04 §5 permits-table quarantine row (§4.1) is fixed here in
  content; adding it to `docs/node/04-node-directory.md` is Child A
  work (this child does not edit existing files).
- No production surface: disposable databases and local proof nodes
  only; test keys only, generated per proof run; the production Master
  key never appears in the repo or in proof fixtures.
