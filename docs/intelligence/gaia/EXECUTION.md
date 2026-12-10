# GAIA — the execution boundary

**Status labels used on this page:** Historical intent · Current implementation · Future work

This page exists so that nobody has to guess. It is an execution-boundary
page, not a claim that GAIA directly executes.

## Historical intent, and what superseded it

The recovered definitions describe GAIA broadly as runtime intelligence,
including execution of authorised actions and tool interaction. The
repository's canonical model is sharper, and
`docs/architecture/intelligence-architecture.md` says so explicitly: earlier
notes that treated AGI or GAIA as the direct executor are superseded; the
Governor authorises and the registered Modula Runtime executes through a
revalidating Command Layer.

This specification preserves the sharper boundary:

> **GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime
> executes through the revalidating Command Layer · Ledger remembers**

Recovered broad GAIA-execution language must not overturn it. Changing it is
an explicit founder decision ([../OPEN_DECISIONS.md](../OPEN_DECISIONS.md),
decision 1), never an editorial drift.

## Current implementation

- GAIA's only output in the governed path is a `GaiaPlan` of
  `ModulaActionProposal`s (`packages/intelligence-contracts/src/domain.ts`).
  The planner has no tool gateway, no database handle and no dispatch path.
- AKI verifies each proposal; the Governor authorises the exact proposal;
  a human approves where required
  (`packages/intelligence-governance/src/aki.ts`, `governor.ts`).
- `assertCommandBoundary` (`packages/intelligence-governance/src/command.ts`)
  revalidates identity, allowed capability, permission, workspace access,
  schema, approval and execution state immediately before dispatch.
- MAR's `MissionRuntime` dispatches through an injected `MissionToolGateway`;
  the server boundary (`services/greenfield-api/src/intelligence/action-boundary.ts`)
  executes only registered `record.query` and `record.create` through the
  existing Greenfield module record service, which rechecks installation,
  collection declaration, account ownership and permission.
- Known residue: the CLI and MCP packages were aligned with the canonical
  boundary in the packages-only boundary-strings change, but app surfaces
  outside that scope still contain the superseded phrase. The exact remaining
  locations are recorded as open decision 4 in
  [../OPEN_DECISIONS.md](../OPEN_DECISIONS.md). The strings describe nothing
  the code does.

## Future work

More registered capabilities, and explicitly local-only native operations,
may widen what can be executed. They may not move who executes. Any future
"GAIA did X" product language must remain shorthand for a governed mission
whose Ledger entries show proposal, verification, authorisation, approval
where required, revalidation and execution as separate, attributable facts.
