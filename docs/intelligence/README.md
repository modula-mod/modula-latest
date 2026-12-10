# Modula Intelligence Architecture Specification

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work
**Verified against:** `modula-latest` main `8832137cff481a7f71eb26ab57ed8feecd23d325` (2026-12-10)
**Language:** en-GB in prose. Code identifiers, routes, enum values and exact quoted strings are preserved verbatim, including where the code uses US spelling (for example `authorization`).

This is the canonical specification of Modula's intelligence architecture. It
defines what each system is, what exists in code today, what is only proposed,
and what remains future work. Where this specification and an older note
disagree about definitions, this specification wins. Where this specification
and the code disagree about behaviour, the code is the truth about behaviour
and the disagreement belongs in [OPEN_DECISIONS.md](OPEN_DECISIONS.md).

## The one-paragraph model

*Historical intent.* Modula's intelligence systems were never intended to be
three separate chatbots. They are different cognitive responsibilities within
a governed intelligence architecture — a Governed AI Operating System. The
ambition is not simply intelligence that knows more, but intelligence that can
establish why it knows something, recognise uncertainty, operate within
defined boundaries, retain knowledge and improve under governance.

**GAIA produces. AKI proves. AGI governs.**

*Current implementation.* The sharper execution boundary that the code
enforces, and that this specification preserves, is:

> **GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime
> executes through the revalidating Command Layer · Ledger remembers**

MAR is the Modula Agent Runtime. The short form above must never be read as
blurring this boundary: GAIA does not directly execute, AKI has no execution
authority, and the Governor never performs the action it authorises. See
[ARCHITECTURE.md](ARCHITECTURE.md) and [gaia/EXECUTION.md](gaia/EXECUTION.md).

## Status discipline

Every page in this specification labels its material:

| Label | Meaning |
| --- | --- |
| **Historical intent** | Recovered architectural intent, principally the definitions supplied by Andrei on 2026-12-10 and dating back to February 2026. See [PROVENANCE.md](PROVENANCE.md). |
| **Current implementation** | Verified directly against repository code, routes, migrations or contracts, with concrete references. |
| **Proposal** | A recommendation that has not been adopted. It changes nothing until an explicit decision adopts it. |
| **Future work** | Intended direction with no working implementation yet. |

> To establish an intelligence ecosystem in which knowledge is earned,
> authority is delegated, actions are accountable, identity is persistent, and
> the user remains sovereign.

*Proposal.* That mission sentence and the constitutional framing around it are
in [INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md). Separation of
cognitive powers is treated there as a foundational architectural principle,
not merely an implementation pattern — and just as clearly distinguished from
the current production topology and from verified implementation.

Architectural ambition must never be presented as implemented capability.
[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) is the single status
table; subsystem pages explain, they do not re-grade.

## Map

### Foundations

- [GLOSSARY.md](GLOSSARY.md) — every term defined once.
- [ARCHITECTURE.md](ARCHITECTURE.md) — the whole system, the flow, the boundaries.
- [PRINCIPLES.md](PRINCIPLES.md) — the non-negotiables.
- [INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md) — separation of cognitive powers, the ten constitutional principles, proposed T0–T4 tiers and knowledge lifecycle, amendment. Proposal where not implemented.
- [PROVENANCE.md](PROVENANCE.md) — where these definitions came from, and what is new.
- [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) — verified status, system by system.
- [OPEN_DECISIONS.md](OPEN_DECISIONS.md) — decisions that still belong to Andrei.

### GAIA — operational intelligence

- [gaia/DEFINITION.md](gaia/DEFINITION.md) · [gaia/RUNTIME.md](gaia/RUNTIME.md) ·
  [gaia/REASONING.md](gaia/REASONING.md) · [gaia/EXECUTION.md](gaia/EXECUTION.md)

### AKI — Artificial Knowledge Incubator

- [aki/DEFINITION.md](aki/DEFINITION.md) · [aki/KNOWLEDGE_INCUBATION.md](aki/KNOWLEDGE_INCUBATION.md) ·
  [aki/VERIFICATION.md](aki/VERIFICATION.md) · [aki/DELIBERATION.md](aki/DELIBERATION.md) ·
  [aki/EVIDENCE.md](aki/EVIDENCE.md) · [aki/VERDICT_CONTRACT.md](aki/VERDICT_CONTRACT.md)

### AGI Governor

- [agi/DEFINITION.md](agi/DEFINITION.md) · [agi/GOVERNOR.md](agi/GOVERNOR.md) ·
  [agi/AUTONOMY.md](agi/AUTONOMY.md) · [agi/AUTHORISATION.md](agi/AUTHORISATION.md) ·
  [agi/EVOLUTION.md](agi/EVOLUTION.md)

### Memory, improvement and local intelligence

- [circuit-memory/DEFINITION.md](circuit-memory/DEFINITION.md) · [circuit-memory/LIFECYCLE.md](circuit-memory/LIFECYCLE.md)
- [kaizen/DEFINITION.md](kaizen/DEFINITION.md) · [kaizen/LOOP.md](kaizen/LOOP.md)
- [nodus/DEFINITION.md](nodus/DEFINITION.md) · [nodus/LOCAL_INTELLIGENCE.md](nodus/LOCAL_INTELLIGENCE.md)
- [moliboo/DEFINITION.md](moliboo/DEFINITION.md) · [moliboo/CAPABILITY_LIFECYCLE.md](moliboo/CAPABILITY_LIFECYCLE.md)

### Runtime and record

- [runtime/MAR.md](runtime/MAR.md) · [runtime/COMMAND_LAYER.md](runtime/COMMAND_LAYER.md) ·
  [runtime/LEDGER.md](runtime/LEDGER.md)
- [foundry/FOUNDRY.md](foundry/FOUNDRY.md) · [claims-graph/CLAIMS_GRAPH.md](claims-graph/CLAIMS_GRAPH.md)

### Contracts

- [contracts/KNOWLEDGE_CONTRACT.md](contracts/KNOWLEDGE_CONTRACT.md) ·
  [contracts/ACTION_CONTRACT.md](contracts/ACTION_CONTRACT.md) ·
  [contracts/EVIDENCE_CONTRACT.md](contracts/EVIDENCE_CONTRACT.md) ·
  [contracts/GOVERNANCE_CONTRACT.md](contracts/GOVERNANCE_CONTRACT.md)

### Security

- [security/TRUST_BOUNDARIES.md](security/TRUST_BOUNDARIES.md) ·
  [security/PERMISSION_MODEL.md](security/PERMISSION_MODEL.md) ·
  [security/HUMAN_OVERSIGHT.md](security/HUMAN_OVERSIGHT.md) ·
  [security/THREAT_MODEL.md](security/THREAT_MODEL.md)

## Relationship to the older architecture docs

*Current implementation.* The pre-existing pages under `docs/architecture/`
remain useful and are not superseded wholesale:

- `docs/architecture/intelligence-architecture.md` — the layer map and phase summary.
- `docs/architecture/intelligence.md` — the GAI-01/GAI-02 governed runtime in detail.
- `docs/architecture/intelligence-security.md` — the GAI-01 security model.
- `docs/architecture/local-intelligence.md` and
  `docs/architecture/intelligence-protocol.md` — shared local-intelligence semantics.
- `docs/architecture/intelligence-phases.md` — the phase checklist.

This specification adds the recovered canonical definitions those pages never
carried (notably that AKI is the Artificial Knowledge Incubator), the status
discipline, and the contracts and open decisions in one place.

## Tree rationale

*Proposal, adopted for this specification only.* The recovered source
recommended a `docs/intelligence/` tree (see [PROVENANCE.md](PROVENANCE.md)).
This specification uses that tree as its base and adds what the recommendation
omitted but the repository already contains: `PROVENANCE.md`,
`IMPLEMENTATION_STATUS.md` and `OPEN_DECISIONS.md` (so status and decisions
have one home each), `runtime/` for MAR, the Command Layer and the Ledger, and
honestly labelled `foundry/` and `claims-graph/` pages. Adopting a
documentation tree adopts no code contract.
