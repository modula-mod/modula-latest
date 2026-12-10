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

## Proposal

Whether AKI should ever *require* evidence — for which risks, claims or
promotions, and with what failure behaviour — is a policy proposal awaiting a
decision ([../OPEN_DECISIONS.md](../OPEN_DECISIONS.md), decision 6), not a
behaviour this specification may assume.

## Future work

Source-quality and relevance scoring, provenance chains for knowledge claims,
contradiction detection that can honestly produce `CONFLICTING_EVIDENCE`, and
evidence repositories AKI can deliberate over. The contract requirements are
in [../contracts/EVIDENCE_CONTRACT.md](../contracts/EVIDENCE_CONTRACT.md).

Evidence requirements must also respect kind and scope. Public factual
knowledge and third-party claims need provenance and corroboration; personal
memory needs provenance and user control; a user-stated preference may be
authoritative in personal scope without public-fact deliberation; a model
inference about the user needs evidence before it is anything more than a
hypothesis. Confidence is not evidence. See
[../contracts/KNOWLEDGE_CONTRACT.md](../contracts/KNOWLEDGE_CONTRACT.md).
