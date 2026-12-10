# AKI — Artificial Knowledge Incubator

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work
**Question:** What can we trust?
**Established:** 9 February 2026 (see [../PROVENANCE.md](../PROVENANCE.md))

## Historical intent

AKI is a cognitive institution responsible for the verification, validation,
deliberation, incubation and governance of knowledge within the Modula
ecosystem. It determines what the intelligence system should **trust**, rather
than simply what it knows. Where a conventional AI generates statistically
probable answers, AKI evaluates whether information, reasoning and proposed
actions are sufficiently justified, trustworthy and safe.

Core responsibilities: knowledge incubation, truth verification, deliberation,
evidence evaluation, provenance, confidence assessment, contradiction
detection, adversarial reasoning, policy verification, knowledge quarantine,
capability verification, benchmarking, and epistemic governance.

What AKI is not:

- a chatbot or personality;
- an autonomous execution engine;
- a single large language model;
- a conventional database;
- an unquestionable source of absolute truth.

AKI may use multiple models, deterministic validators, knowledge graphs,
evidence repositories and reasoning mechanisms to reach a verdict. The
fundamental principle: intelligence must be capable of questioning itself
before being trusted to act.

## Current implementation

AKI v0 is an independent deterministic decision fabric, not a second call to
GAIA's model — there is no model in the governed path at all.

- `DeterministicAkiDecisionFabric` in `packages/intelligence-governance/src/aki.ts`,
  behind the provider-neutral `DecisionEngine` interface in
  `packages/intelligence-contracts/src/domain.ts`.
- Checks: schema, capability registration, permission, policy, risk and
  evidence, each a stable `AkiCheck` with a reason code, persisted in
  `intelligence_aki_decisions` (migration 056).
- AKI has no execution authority. Its verdict is a decision input to the
  Governor, and `deny` always blocks.

Detail: [VERIFICATION.md](VERIFICATION.md), [EVIDENCE.md](EVIDENCE.md),
[VERDICT_CONTRACT.md](VERDICT_CONTRACT.md). Honest limits:
[../IMPLEMENTATION_STATUS.md](../IMPLEMENTATION_STATUS.md).

## Future work

Knowledge incubation ([KNOWLEDGE_INCUBATION.md](KNOWLEDGE_INCUBATION.md)),
deliberation ([DELIBERATION.md](DELIBERATION.md)), contradiction detection
over a Claims Graph, benchmarking of intelligence quality, and full epistemic
governance. The `DecisionEngine` contract already permits future deterministic
validators, policy engines, local/specialist/frontier models and ensembles
without making any provider "AKI".

*Proposal.* In constitutional terms AKI is knowledge lifecycle management, not
only a verification layer: epistemic status, scope, kind, challenge and
supersession. See [../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
Its limitation stands in every version: AKI cannot declare absolute truth or
grant execution authority.
