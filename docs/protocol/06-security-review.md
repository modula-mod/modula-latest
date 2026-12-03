# 06 — Security review notes

Status: proposed design specification (GF-D01-01 acceptance item). This
is a review of the spec as written, not a certification of any
implementation. A production implementation needs its own review against
these notes before carrying real traffic.

## Threat model

| Threat | Mitigation in this spec | Residual / open |
|---|---|---|
| Forged envelope (attacker signs with a key they control) | Signature verified against the origin node's published key (03-envelope.md step 5); unknown keys rejected (04-transport.md). | Key distribution and trust roots are GF-D04-01. A compromised registry is a compromise of trust. |
| Duplicated / replayed envelope | event_id dedupe + per-aggregate sequence checks (03-envelope.md steps 7, event semantics). | Clock skew on expiry; sequence reset after a crash must be prevented by durable sequence state. |
| Revoked / compromised node key | Revocation published by the Master; peers reject revoked keys (02-node-discovery.md, 04-transport.md). | No revocation push channel in v1.0; propagation delay is an accepted gap, mitigated by re-checking before authority-changing events. |
| Identity takeover during migration | Signed transfer plan + fresh authentication + consent bound to plan and destination (05-transfer-contract.md step 3); authority epoch fencing (steps 8–9). | Portable principal format is GF-D02-01; the handle question is open. |
| Split-brain writes (two authoritative writers) | One authoritative writer per aggregate; fencing by authority epoch; atomic authority switch; failure policy stops writes when authority is ambiguous (05-transfer-contract.md). | Requires the engine's compare-and-swap to be genuinely atomic; test with crash-resume and replay tests. |
| Stale writer after cutover | Post-cutover source reactivation is forbidden without an independently authorised reverse handoff (05-transfer-contract.md). | Reverse handoff design is EXT-017; until it exists, recovery is manual. |
| SSRF via peer-supplied URLs | Allow-listing, scheme restriction, size/time limits (04-transport.md). | Allow-list contents are an operator decision; defaults must be deny-all. |
| Privacy leak (private data on public streams) | privacy_classification; private/system envelopes never enter public streams (03-envelope.md); private migration uses separately authorised channels (V2 privacy boundary). | Enforcement is per-node; a malicious node can leak what it legitimately received. No technical fix in v1.0 — this is a trust and audit matter. |
| Master compromise | Master holds no private child data, no child private keys, and does not proxy traffic (01-overview.md). Damage is limited to false discovery / revocation records. | Discovery-record expiry bounds the damage window; emergency revocation is EXT-004 / Master outage behaviour. |
| Master outage | Local functions continue under bounded cached trust; expired cached records must not open writes (02-node-discovery.md). | Bounded window length is an operator policy, not set here. |

## Privacy boundary (normative)

Private messages, personal notes, credentials and attachments are not
public federation events. Private migration requires separate authorised
channels. A node that receives private-classified data must treat it
under the same boundary: it may not republish it to public streams, and
it must delete it when the owning principal's retention policy requires
it. Data residency, operator access boundaries, consent, encryption,
retention and deletion across replicas are EXT-011; this spec only
defines the classification field and the exclusion rule.

## Key separation (normative)

Node keys, identity-delegation keys, publisher release keys and
settlement keys are separate key types. A design that reuses one key
across these roles is non-conformant. This mirrors the GF-D02-01
acceptance criterion and applies to node keys from the start.

## Founder decision applied

FD-003 (2026-12-03): @modula.digital addresses and future Modula phone
numbers are independent of the user's home node. Consequences for this
spec: the envelope's principal_id must not be assumed to encode a home
node or a mailbox location; routing (02-node-discovery.md) resolves the
home node from the Master directory, never from the address; mailbox
routing mechanics are out of scope here and remain open decisions
(OD-001, OD-002 in the V3 open decisions).

## Open security questions

- Node key distribution, trust roots and rotation schedule (GF-D04-01).
- Delegation format and key lifecycle (GF-D02-01).
- Revocation push channel and maximum propagation delay.
- Relay attestation (GF-D05-01).
- Emergency account recovery after permanent node loss (EXT-004).
- Audit log format for federation events (who saw what, when) — needed
  before any production traffic, not defined here.
