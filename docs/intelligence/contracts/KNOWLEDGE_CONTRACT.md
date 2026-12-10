# Knowledge contract

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

`packages/intelligence-contracts/src/knowledge.ts`, implemented in this
change: `KnowledgeKind` (including `permission_delegation`, named so the API
can reject it as an authority record), `KnowledgeScope`, `KnowledgeState`,
`KnowledgeClaim`, `KnowledgeEvidence`, `ClaimRelation` and
`KnowledgeAssessment`, whose outcome vocabulary is deliberately not the AKI
action verdict contract. Implemented in this change (migration 176, routes under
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

The older fragments remain separate:

- Evidence references on action proposals (`EvidenceReference`,
  `packages/intelligence-contracts/src/domain.ts`; `intelligence_evidence`,
  migration 056). See [EVIDENCE_CONTRACT.md](EVIDENCE_CONTRACT.md).
- Circuit cards and revisions with states `draft`, `validating`, `active`,
  `deprecated`, `quarantined` (migration 056), and no service.
- Consent-gated, user-approved Nodus Kaizen memory mirrors (migration 104).
- Foundry dataset/run provenance with approval states (migration 135).

Those fragments are not the knowledge lifecycle above, and none may be
described as one.

## Epistemic states

The AKI knowledge-lifecycle states, implemented in this change for personal
and workspace claims — **not** the live AKI verdict contract
(`allow | allow_with_conditions | require_approval | deny | abstain`), and not
the proposed verdict language either:

- **Observed** — raw information enters the system.
- **Hypothesised** — a potential interpretation is formed.
- **Incubating** — evidence is collected and competing explanations examined.
- **Validated** — applicable verification requirements have passed.
- **Canonical** — accepted into trusted knowledge **within a defined scope**,
  and still challengeable. New evidence can invalidate something previously
  accepted.
- **Quarantined** — unreliable or disputed knowledge, isolated visibly.
- **Rejected** — failed verification requirements.
- **Superseded** — replaced by stronger or newer evidence.
- **Expired** — no longer sufficiently current.

## Future work: requirements any implementation must meet

**Kind before status.** Epistemic state is meaningless without knowing what
kind of thing is being held. At minimum, distinguish:

- user-stated preference;
- user instruction;
- permission or delegation;
- personal memory;
- model inference;
- third-party claim;
- public factual knowledge.

A user's own preference may be authoritative in personal scope without
public-fact deliberation. A model inference about the user is not — it starts
hypothesised at best, however confident the model sounds. Permissions and
delegations are authority records, not beliefs, and are governed by
[GOVERNANCE_CONTRACT.md](GOVERNANCE_CONTRACT.md).

**Every knowledge record carries:** provenance, evidence, confidence (only
when calibrated), scope, privacy class, retention, and a challenge and
supersession path. Scope is explicit — personal, workspace, platform or public
— and knowledge never silently changes scope. `local-only` knowledge stays
local.

**Transitions are governed.** Promotion to canonical is an authorised decision
with human oversight scaled to risk; quarantine and expiry can be immediate;
rejection and supersession preserve history; erasure of private content must
be possible without silently rewriting accountability (tombstones, retention,
redaction, possibly cryptographic erasure — see
[../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md)).

**User controls are contractual:** inspect, correct, challenge, export and
delete, in language a person can act on.
