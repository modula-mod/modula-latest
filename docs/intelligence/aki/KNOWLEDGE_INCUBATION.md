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

There is no knowledge-incubation runtime. What exists are honest fragments,
none of which should be renamed into incubation:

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
