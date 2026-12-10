# AKI — knowledge incubation

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

## Historical intent

Incubation is the responsibility the name carries: develop raw information
into structured knowledge. Raw information arrives as records, documents,
claims, corrections, module declarations and model output. None of it is
trusted on arrival. Incubation is the governed path by which some of it earns
trust: provenance established, evidence evaluated, contradictions surfaced,
confidence assessed, unreliable material quarantined, and only then promotion
considered.

Incubation is deliberately not ingestion. A system that stores everything it
is told and retrieves it fluently has a database with confidence, not
knowledge.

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

Assessment alone never validates and nothing auto-promotes. `insufficient` is
abstention: the claim cannot be established, and promotion is refused, not
guessed. A model inference is never eligible on intake or derived evidence
alone; third-party and public factual claims need two independent sources;
the owner is authoritative for their own preference or instruction in
personal scope only. The remaining fragments stay fragments:

- AKI v0 evidence checks on action proposals (`packages/intelligence-governance/src/aki.ts`):
  evidence state, not knowledge development. See [EVIDENCE.md](EVIDENCE.md).
- Circuit contracts and tables (migration 056) with a `quarantined` state, but
  no service that incubates, promotes or reuses Circuits. See
  [../circuit-memory/LIFECYCLE.md](../circuit-memory/LIFECYCLE.md).
- Nodus Kaizen proposals (migration 104): consent-gated, user-approved,
  bounded memory/persona/tuning changes for one account. That is personal
  improvement under the user's control, not AKI epistemic governance.
- Foundry Stage 0 provenance (migration 135): dataset and run records with
  approval states and gates. Provenance for model development, not a general
  knowledge institution.

## Future work

A real incubation pipeline must specify, before it is built:

1. **Intake and provenance** — every candidate claim carries where it came
   from, when, and under whose authority it was captured. No provenance, no
   incubation.
2. **Structuring** — claims, evidence and relationships in a form
   contradiction detection can actually work on (see
   [../claims-graph/CLAIMS_GRAPH.md](../claims-graph/CLAIMS_GRAPH.md)).
3. **Evaluation** — evidence quality, source reliability, adversarial
   challenge and confidence, with abstention as a normal outcome.
4. **Quarantine** — unreliable or unverified material isolated pending
   investigation, visible as quarantined rather than silently dropped or
   silently trusted.
5. **Promotion** — a Governor-authorised decision with human oversight where
   the stakes require it, recorded in an append-only record. Success,
   frequency and fluency never promote anything by themselves.
6. **Retirement** — trusted knowledge can be superseded or withdrawn without
   rewriting history.

The knowledge contract requirements are collected in
[../contracts/KNOWLEDGE_CONTRACT.md](../contracts/KNOWLEDGE_CONTRACT.md).
Sequencing is an open decision.

## Proposal: epistemic status and lifecycle

AKI should concentrate on determining the epistemic status of information:
the institutional management of what the intelligence believes, why it
believes it, and under what circumstances that belief should change. Proposed
states — Observed, Hypothesised, Incubating, Validated, Canonical,
Quarantined, Rejected, Superseded, Expired — are defined with scope and kind
corrections in [../contracts/KNOWLEDGE_CONTRACT.md](../contracts/KNOWLEDGE_CONTRACT.md).

Three corrections are constitutional, not editorial. Canonical always means
canonical within a defined scope and remains challengeable. Kind comes before
status: a user's own preference may be authoritative in personal scope without
public-fact deliberation, while a model inference about the user is not
authoritative at any confidence. And these are proposed epistemic states, not
the live AKI verdict contract (`allow | allow_with_conditions |
require_approval | deny | abstain`).
