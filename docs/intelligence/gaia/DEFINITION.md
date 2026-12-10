# GAIA — definition

**Status labels used on this page:** Historical intent · Current implementation · Future work
**Question:** What can we do?

## Historical intent

GAIA is Modula's operational intelligence: the active intelligence that
people, agents and modules interact with. Its responsibilities are
understanding intentions and context, reasoning about problems, planning
structured work, generating content and artefacts, context awareness across
identities, modules and environments, adaptation, knowledge acquisition, and
providing operational intelligence to agents.

GAIA is not the ultimate authority. It may propose an action, but it must not
independently grant itself permission to perform that action or bypass AKI
verification.

No founder-confirmed expansion of the name GAIA is known. This specification
invents none; see [../OPEN_DECISIONS.md](../OPEN_DECISIONS.md).

The recovered historical source also lists tool interaction and execution of
authorised operations among GAIA's responsibilities. That broad language is
history. The current boundary is sharper and governs: GAIA proposes, and
MAR/Modula Runtime executes through the revalidating Command Layer. See
[EXECUTION.md](EXECUTION.md).

## Current implementation

In the governed server path, GAIA is a provider-neutral planner interface and
a deterministic planner — nothing more, and deliberately so:

- `GaiaPlanner`, `GaiaPlanningInput`, `GaiaPlan`, `GaiaPlanStep`,
  `GaiaAvailableAction` in `packages/intelligence-contracts/src/domain.ts`.
- GAI-01 `DeterministicTestPlanner` and GAI-02 `DynamicPlanner` in
  `packages/intelligence-governance/src/gaia.ts`. No model call anywhere in
  the governed path.
- A proposal records `requestedBy: 'gaia'` (`ModulaActionProposal`); migration
  056 constrains `intelligence_proposals.requested_by = 'gaia'`.

Detail: [RUNTIME.md](RUNTIME.md) and [REASONING.md](REASONING.md). Status:
[../IMPLEMENTATION_STATUS.md](../IMPLEMENTATION_STATUS.md).

## Future work

A model-backed GAIA — general understanding, reasoning and generation — may
later sit behind `GaiaPlanner`. When it does, its output remains a proposal:
structured, bounded to advertised capabilities, verified by AKI, authorised
by the Governor and revalidated by the Command Layer. A better planner never
earns a shorter path to execution.
