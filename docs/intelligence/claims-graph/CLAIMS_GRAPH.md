# Claims Graph

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

The Claims Graph is evidence-backed knowledge relationships — the layer map's
"map of what is believed". Claims, the evidence for and against them, their
provenance, and their contradictions, in a form AKI can deliberate over and a
person can inspect. It is the natural substrate for knowledge incubation,
contradiction detection and epistemic governance.

## Current implementation

Implemented in this change (migration 176, routes under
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

Evidence belongs to one claim in v1, so there is no shared-evidence graph
and no cross-scope leakage by construction. Workspace members may read, add
evidence and challenge; validate, promote, quarantine, reject, supersede and
delete are owner acts. Related fragments that remain separate: AKI v0 evidence
references on action proposals, Circuit contracts, Kaizen memory mirrors, and
Foundry provenance. See [../IMPLEMENTATION_STATUS.md](../IMPLEMENTATION_STATUS.md).

Trusted state never survives contradicting evidence on the claim itself:
recording such evidence against a validated or canonical claim keeps the
evidence and reopens the claim to incubating in the same transaction, and
assessment reopens any trusted claim it finds carrying contradicting
evidence. Every lifecycle mutation re-reads the claim row under a row lock
inside its transaction, so evidence and promotion serialise rather than
race. A merely contradictory live claim is surfaced in the assessment but
does not by itself demote the incumbent; challenge or supersession is the
deliberate act. Lazy expiry runs before list filtering, counting and
pagination. Source identifiers and hashes are unverified recorded references
(URLs are never fetched and there is no source scoring), so corroboration
means distinct recorded references, nothing stronger. Quarantine has no
release act in v1: a quarantined claim exits only to rejected, expired or
deleted, and the quarantined-to-incubating transition in the code and
PostgreSQL guard is reserved for a later, deliberate release act.

## Future work

Still future work: platform and public scope (no authority model for who may
canonise platform knowledge), AKI deliberation and verifier ensembles,
source-quality scoring, calibrated confidence, shared evidence, a consented
Kaizen or Nodus bridge, wiring claims into action verification, and native or
web interfaces. Contradictions are surfaced, never averaged away, in what is
built; deliberation over them is not claimed.
