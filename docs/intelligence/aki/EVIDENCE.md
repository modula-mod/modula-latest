# AKI — evidence

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

## Historical intent

Evidence evaluation and provenance: assess the quality and relevance of
sources, and establish where knowledge originated. AKI's whole claim to trust
rests on being able to show its evidence — or to say plainly that it has none.

## Current implementation

- `EvidenceReference` (`packages/intelligence-contracts/src/domain.ts`):
  `id`, `kind` (`record | document | api | user_input | system | derived`),
  optional `sourceId`, `uri`, `hash`, `capturedAt`. Evidence stores references
  and metadata, not fabricated support. Rows live in `intelligence_evidence`
  (migration 056).
- `evidenceState` (`packages/intelligence-contracts/src/evidence.ts`) returns
  `NO_EVIDENCE` or `INSUFFICIENT_EVIDENCE` for an empty set (depending on
  whether evidence was required), `INSUFFICIENT_EVIDENCE` for a reference
  without an id or a `derived` reference with neither source nor hash, and
  otherwise `EVIDENCE_PRESENT`. It never returns `CONFLICTING_EVIDENCE`;
  that value is reserved.
- GAI-02 supplies real evidence for registered capabilities: in MAR
  `verifyPhase` (`packages/mar-runtime/src/runtime.ts`), the tool gateway
  revalidation call (`tools.revalidate`, implemented for the governed server
  boundary in
  `services/greenfield-api/src/intelligence/action-boundary.ts`) returns the
  live catalogue descriptor plus its SHA-256 before AKI evaluates.
  `verifyPhase` records that descriptor as a `derived` reference
  (`catalog:<capability>`), so registered actions record `EVIDENCE_PRESENT`
  instead of `NO_EVIDENCE`. This gateway revalidation is not the Command
  Layer check: `assertCommandBoundary` is the later pre-execution
  revalidation immediately before execution. The canonical boundary is
  unchanged — GAIA proposes, AKI verifies, Governor authorises,
  MAR/Modula Runtime executes through the revalidating Command Layer, and
  Ledger remembers.
- Evidence is supplied, never required, in the current governed path: gateways
  that cannot provide a descriptor keep verifying exactly as before, and AKI
  must not abstain a valid read for lack of it.
- Unsupported derived "model reasoning" is not accepted as evidence. Provider
  chain-of-thought is neither required nor evidence.

- Knowledge evidence, implemented in this change: Implemented in this change (migration 176, routes under
  `/v1/intelligence/knowledge/claims`, `MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED`
  default off, so every route answers `CAPABILITY_DISABLED` until enabled; not
  deployed by this change): personal and workspace claims as first-class scoped
  records with structured subject, predicate, value and polarity; server-written
  intake provenance plus evidence for and against; deterministic AKI assessment
  (`packages/intelligence-governance/src/knowledge.ts`) over normalised
  subject and predicate within one scope; the lifecycle observed or hypothesised,
  incubating, validated, canonical, quarantined, rejected, superseded, expired,
  guarded identically in code and PostgreSQL; canonical promotion only as an
  explicit human act by the owner, re-assessed inside the transaction; challenge,
  supersession relations, lazy expiry on first touch (no worker sweep), and hard
  deletion leaving a content-free append-only event carrying the claim hash.
  Confidence is `null`: no calibrated method exists. Platform and public scope,
  `local-only` intake and permission delegations are rejected; delegations are
  authority records, not knowledge. URLs are recorded, never fetched. No model
  call, no deliberation, no source-quality scoring, no free-text semantic
  contradiction, and no change to the mission evidence path or the live AKI
  action verdicts.

## Proposal

Whether AKI should ever *require* evidence — for which risks, claims or
promotions, and with what failure behaviour — is a policy proposal awaiting a
decision ([../OPEN_DECISIONS.md](../OPEN_DECISIONS.md), decision 6), not a
behaviour this specification may assume.

## Future work

Source-quality and relevance scoring, deliberation over evidence, and any
producer of the mission contract value `CONFLICTING_EVIDENCE`: knowledge
conflicts live in `KnowledgeAssessment`, and the mission evidence path is
byte-for-byte unaffected by the knowledge service. The contract requirements are
in [../contracts/EVIDENCE_CONTRACT.md](../contracts/EVIDENCE_CONTRACT.md).

Evidence requirements must also respect kind and scope. Public factual
knowledge and third-party claims need provenance and corroboration; personal
memory needs provenance and user control; a user-stated preference may be
authoritative in personal scope without public-fact deliberation; a model
inference about the user needs evidence before it is anything more than a
hypothesis. Confidence is not evidence. See
[../contracts/KNOWLEDGE_CONTRACT.md](../contracts/KNOWLEDGE_CONTRACT.md).
