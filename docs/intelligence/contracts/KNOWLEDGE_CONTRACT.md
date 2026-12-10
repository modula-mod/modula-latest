# Knowledge contract

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

There is no general knowledge contract in code. The verified fragments:

- Evidence references on action proposals (`EvidenceReference`,
  `packages/intelligence-contracts/src/domain.ts`; `intelligence_evidence`,
  migration 056). See [EVIDENCE_CONTRACT.md](EVIDENCE_CONTRACT.md).
- Circuit cards and revisions with states `draft`, `validating`, `active`,
  `deprecated`, `quarantined` (migration 056), and no service.
- Consent-gated, user-approved Nodus Kaizen memory mirrors (migration 104).
- Foundry dataset/run provenance with approval states (migration 135).

None of these is a knowledge lifecycle, and none may be described as one.

## Proposal: epistemic states

Proposed AKI knowledge-lifecycle states — **not** the live AKI verdict contract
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
