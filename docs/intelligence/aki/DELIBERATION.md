# AKI — deliberation

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

Deliberation is AKI examining competing arguments and interpretations before
a verdict: adversarial reasoning that challenges assumptions and proposed
conclusions, contradiction detection across claims, and confidence assessment
that says how reliable a conclusion actually is. A cognitive institution
deliberates; a validator only checks. AKI is intended to be both, in that
order of ambition.

Deliberation must never become theatre. Multiple models agreeing with each
other is not evidence, a long reasoning trace is not provenance, and a
confident synthesis of unverified claims is still unverified.

## Current implementation

No deliberation runtime exists. AKI v0 is a single deterministic pass over
schema, registration, permission, policy, risk and evidence
(`packages/intelligence-governance/src/aki.ts`). The contracts reserve room
for more — `AkiCheckSource` includes `model` and `ensemble`, `AkiDecision`
carries `conflicts` and optional `confidence`, `EvidenceState` includes
`CONFLICTING_EVIDENCE` — but v0 produces none of those. Reserved contract
space is not capability, and this specification does not present it as such.

## Future work

A deliberation service, when commissioned, should be required to:

1. State the claim or proposal under examination and the evidence admitted,
   with provenance for each item.
2. Argue against it deliberately: adversarial checks are named checks with
   reason codes, not a vibe.
3. Surface contradictions explicitly in `conflicts`, rather than averaging
   them away.
4. Report confidence only when it is calibrated and measurable; otherwise
   abstain.
5. Keep deterministic gates deterministic. Deliberation may inform a verdict;
   it may not talk its way past a schema, permission, policy or financial
   `deny`.
6. Record what was considered in an append-only record, without storing
   secrets or treating chain-of-thought as evidence.

Deliberation depends on evidence and provenance foundations that do not exist
yet ([KNOWLEDGE_INCUBATION.md](KNOWLEDGE_INCUBATION.md),
[../claims-graph/CLAIMS_GRAPH.md](../claims-graph/CLAIMS_GRAPH.md)).
Sequencing is an open decision.
