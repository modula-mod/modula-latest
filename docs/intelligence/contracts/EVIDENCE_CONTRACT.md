# Evidence contract

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

- `EvidenceReference`: `id`, `kind`
  (`record | document | api | user_input | system | derived`), optional
  `sourceId`, `uri`, `hash`, `capturedAt`
  (`packages/intelligence-contracts/src/domain.ts`; `intelligence_evidence`,
  migration 056).
- `EvidenceState`: `EVIDENCE_PRESENT | NO_EVIDENCE | INSUFFICIENT_EVIDENCE |
  CONFLICTING_EVIDENCE`. The helper in
  `packages/intelligence-contracts/src/evidence.ts` never produces
  `CONFLICTING_EVIDENCE`; it is reserved.
- A `derived` reference without a source or hash is insufficient. Unsupported
  derived "model reasoning" is not evidence, and provider chain-of-thought is
  neither required nor evidence.
- GAI-02 supplies the live capability descriptor plus SHA-256 as `derived`
  evidence for registered capabilities. Evidence is supplied, never required,
  in the current governed path.
- Evidence stores references and metadata, not fabricated support, and never
  secrets. Ledger payloads redact secrets-shaped keys before persistence.

Detail: [../aki/EVIDENCE.md](../aki/EVIDENCE.md).

## Proposal

Whether AKI should ever require evidence, and for which risks, tiers, claims or
promotions, is an open policy decision. The proposed knowledge lifecycle would
make evidence mandatory for validation and canonical promotion in most kinds
and scopes — with the deliberate exception that a user's own stated preference
may be authoritative in personal scope without public-fact deliberation. See
[KNOWLEDGE_CONTRACT.md](KNOWLEDGE_CONTRACT.md).

## Future work: requirements

- Provenance chains: who or what produced this, when, from what, under whose
  authority, and with what privacy class.
- Source quality and relevance, assessed rather than assumed; confidence only
  when calibrated. Confidence is not evidence.
- Contradiction as a first-class outcome, so `CONFLICTING_EVIDENCE` can be
  produced honestly and deliberation has something real to examine.
- Evidence retention and erasure rules that coexist with accountability:
  tombstones and redaction rather than silent rewriting or undeletable private
  content.
- Evidence a person can inspect. "AKI verified it" without inspectable
  evidence is a claim, not verification.
