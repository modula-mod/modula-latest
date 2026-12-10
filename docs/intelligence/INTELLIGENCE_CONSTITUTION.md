# Intelligence Constitution

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work
**Provenance:** constitutional-architecture proposal shared by Andrei on
2026-12-10, folded into this specification with corrections. See
[PROVENANCE.md](PROVENANCE.md).

> To establish an intelligence ecosystem in which knowledge is earned,
> authority is delegated, actions are accountable, identity is persistent, and
> the user remains sovereign.

## What this page is, and is not

*Proposal, as foundational specification principles.* The separation of
cognitive powers is a foundational architectural principle of Modula, not
merely an implementation pattern: the architecture should remain valid even if
every underlying language model is replaced in five years.

That foundational intent must be distinguished from two other things. It is
not a representation of the current production topology — institutions here are
responsibilities and jurisdictions, not necessarily separate services. And it
is not verified implementation: the knowledge lifecycle, the T0–T4 governance
tiers, the proposed MCIA name, full epistemic governance, continuity testing
and physical Ledger erasure are proposal or future work unless current
code proves otherwise. [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)
remains the single status table.

"Modula Constitutional Intelligence Architecture (MCIA)" is a **proposed name
and an open decision** ([OPEN_DECISIONS.md](OPEN_DECISIONS.md)), not an adopted
product name or a marketing claim.

## Separation of cognitive powers

*Proposal / foundational intent, corrected to the canonical rules.* Each
institution has jurisdiction, responsibilities and limitations. No single
institution should possess unrestricted cognitive, legislative, executive and
historical power.

| Institution | Power | Limitation |
| --- | --- | --- |
| GAIA | Reasoning, imagination and planning | Cannot authorise its own actions, and does not directly execute. |
| AKI | Knowledge incubation and verification | Cannot declare absolute truth or grant execution authority. |
| AGI Governor | Governance and authorisation | Must never override an AKI rejection, escalate its own permissions, or conceal actions. AKI `deny` blocks; `abstain` requires a human. |
| MAR | Execution of the governed mission cycle | Cannot exceed the authorised scope. |
| Command Layer | Structured capability invocation **and revalidation** of the exact command, authorisation, capability registration, scope and idempotency/approval conditions immediately before execution | Cannot bypass governance, and earlier checks never substitute for it. |
| Ledger | Accountability and historical evidence | Cannot silently rewrite history — and must still honour privacy and erasure (below). |
| Circuit Memory | Knowledge retention and continuity | Cannot treat every observation as verified knowledge. |
| Kaizen | Continuous improvement | Cannot introduce unapproved changes to the constitutional architecture, identity-continuity rules or user-sovereignty boundaries. |

*Current implementation.* The enforced boundary today is narrower and real:
GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime
executes through the revalidating Command Layer · Ledger remembers. The
Governor limitation above is not aspirational wording — `GovernorV0` maps AKI
`deny` to `blocked` and `abstain` to `human_required`, and no code path lets
the Governor widen its own authority.

## The ten constitutional principles

*Proposal, tightened.* Small, stable and explicitly amendable (below). Not
every design preference is constitutional law.

1. **User sovereignty.** Intelligence operates through explicit, revocable
   authority delegated by the user. Any legal, safety or platform constraints
   that limit delegation must be explicit and auditable, never silent model
   discretion.
2. **Separation of powers.** No institution has unrestricted control over the
   entire intelligence lifecycle.
3. **Knowledge is not truth by default.** Generated information must not
   automatically become canonical knowledge. Canonical always means canonical
   within a defined scope, and remains challengeable.
4. **Capability is not permission.** Knowing how to perform an operation does
   not confer authority to perform it.
5. **Confidence is not evidence.** Model certainty cannot substitute for
   verification.
6. **Autonomy is delegated.** Autonomous behaviour must remain within explicit,
   revocable boundaries, scaled to risk rather than to fluency.
7. **Identity is model-independent.** An agent's continuity must not depend on
   a particular model provider — and continuity must be evidenced, not asserted
   (see [moliboo/DEFINITION.md](moliboo/DEFINITION.md)).
8. **Accountability is mandatory.** Consequential actions must be attributable
   and auditable, without making private content undeletable.
9. **Improvement is governed.** Intelligence cannot silently modify its own
   constitutional restrictions, identity-continuity rules or user-sovereignty
   boundaries.
10. **Uncertainty is legitimate.** Abstaining is preferable to manufacturing
    certainty; AKI `abstain` requires a human.

## Governance tiers T0–T4

*Implemented in this change, not deployed by it; T4 authority remains future work.* Not every operation requires a full deliberation
cycle: lightweight where possible, rigorous where necessary. The tiers are
**risk-based, not verb-based**. Reading is not automatically T0 or low-risk;
sensitive reading can escalate. Tier selection must consider reversibility,
privacy sensitivity, external impact, financial exposure, permission
escalation, identity/relationship impact, data scope and uncertainty. The
examples are illustrative, not fixed classifications.

| Tier | Classification | Illustrative example | Governance |
| --- | --- | --- | --- |
| T0 | Passive | Reading one's own ordinary note, within existing scope | Existing permissions |
| T1 | Routine | Organising notes reversibly | Deterministic validation |
| T2 | Consequential | Sending an email; reading sensitive or wide-scope private data | Contextual verification and authorisation |
| T3 | High-risk | Financial transactions; irreversible or identity-affecting actions | Strong verification and approval |
| T4 | Constitutional | Modifying governance policies or this constitution | Independent review and explicit authority |

*Current implementation.* Implemented in this change, not deployed by it (migration 178,
`packages/intelligence-governance/src/tiers.ts`, policy `tiers-v1`):
deterministic risk-based classification reconciled with `ActionRisk`, the
live AKI verdicts and Governor authorisation. Ordinary reads are T0, personal
reversible writes T1; external impact, sensitive reads, wide-scope reads (an
effective query limit of 100 or more) and shared-scope writes are T2;
financial exposure, irreversible writes, privileged actions, permission
escalation, identity impact and uncertainty are T3; constitutional change is
T4. A tier can only narrow: T2/T3 raise an otherwise autonomous proposal to
`human_required`, T4 is blocked by default because no T4 authority holder
exists, financial still blocks, AKI `deny` blocks and `abstain` requires a
human. Sensitivity is an upgrade-only manifest declaration, and today's
catalogue declares none, so no current read is reclassified as sensitive; the
sensitive path is proven with a declaring fixture, and a query asking for 100
or more rows is wide by design and now requires approval. The reserved
`supervised` and `allow_with_conditions` values still have no producer. See [agi/AUTONOMY.md](agi/AUTONOMY.md).

## Knowledge lifecycle and epistemic status

*Proposal / future work.* AKI should implement knowledge lifecycle management:
not storing and retrieving information, but determining its epistemic status —
what the intelligence believes, why, and under what circumstances that belief
should change. The proposed states, with scope and kind corrections, are
specified in [aki/KNOWLEDGE_INCUBATION.md](aki/KNOWLEDGE_INCUBATION.md) and
[contracts/KNOWLEDGE_CONTRACT.md](contracts/KNOWLEDGE_CONTRACT.md).

They are **proposed epistemic states, not the live AKI verdict contract**.
Current verdicts remain `allow`, `allow_with_conditions`, `require_approval`,
`deny` and `abstain`; neither the proposed `PASS | DENY | ABSTAIN | QUARANTINE`
language nor the lifecycle states may be substituted for them.

## Accountability, privacy and erasure

*Current implementation.* The mission Ledger is append-only by PostgreSQL
trigger, with secrets-shaped keys redacted before persistence
([runtime/LEDGER.md](runtime/LEDGER.md)).

*Implemented in this change, not deployed by it.* Tombstones and read
redaction (migration 179, flag-gated off by default): the owner of a terminal
mission can stop its private content being served at every API read path,
while accountability for the fact and authority of the action — identifiers,
verdicts, risks, tiers, checks and reason codes — survives, and no history is
rewritten.

*Proposal / required design work.* Simple immutability is still not sufficient,
and logical redaction is not erasure: the stored rows remain,
access-controlled and append-only. Retention rules, physical or cryptographic
erasure, backup interaction and legal-hold rules are undecided design work.
Until they exist, no claim should present immutability and sovereignty as
already reconciled.

## Amendment

*Proposal.* This constitution stays small, stable and explicitly amendable.
Constitutional change is T4: independent review, explicit authority, recorded
rationale, migration and compatibility analysis, and an audit trail. Kaizen
cannot silently modify constitutional restrictions, identity-continuity rules
or user-sovereignty boundaries — improvement proposes; constitutional change
is decided.

## Institutional-layer positioning

*Historical intent / proposal.* Most AI companies compete at the model layer.
Modula could compete at the institutional layer above models: persistent
identity, user-owned intelligence and memory, governed autonomy, knowledge
provenance, portable intelligence, verifiable execution, trustworthy
third-party capabilities and model independence. These could become defensible
architectural advantages **if implemented consistently** across Moliboo,
modules, agents, GreenField nodes and the wider ecosystem. The conditional is
part of the claim.
