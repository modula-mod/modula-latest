# AGI Governor — the Governor

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

`GovernorV0.decide` (`packages/intelligence-governance/src/governor.ts`) takes
one proposal and its exact `AkiDecision`, and returns one `GovernorDecision`:
mission and proposal identity, `authorization` (code spelling), allowed
capabilities, constraints, and the `akiDecisionId` it rests on.

The mapping, exactly as coded:

| Input | Authorisation |
| --- | --- |
| AKI `deny`, or financial risk | `blocked` |
| AKI `abstain` | `human_required` |
| AKI `allow` + `read_only` | `autonomous` |
| `write_reversible` | `human_required` |
| `write_irreversible`, `external_side_effect`, `privileged`, `unknown` | `human_required` |
| Anything else | `blocked` |

Constraints always name the AKI decision and risk (`AKI_DECISION:<id>`,
`RISK:<risk>`), plus `VALID_APPROVAL_REQUIRED` or `EXECUTION_PROHIBITED` where
applicable. A blocked decision allows no capabilities; any other decision
allows exactly the proposal's capability — never a family, never a standing
grant.

The contract type `GovernorAuthorization` also reserves `supervised`, which
v0 never produces. The Command Layer already treats `supervised` like
`human_required` (a current approved approval is required), so the reserved
value cannot become a quiet path around approval.

What v0 is not: it holds no objectives between missions, manages no policy
lifecycle, evaluates no performance, promotes no knowledge, and governs no
deployment. It is an authorisation function with the right invariants.

## Future work

Mission and objective management above single proposals, orchestration across
intelligence systems and agents, policy lifecycle with versioned policies, and
self-evaluation fed by Ledger and Kaizen evidence. Requirements: every
decision attributable to the AKI decision and policy version it rests on;
no override of an AKI rejection; no self-escalation; no concealment; and human
oversight that scales with risk rather than with convenience. See
[../contracts/GOVERNANCE_CONTRACT.md](../contracts/GOVERNANCE_CONTRACT.md).

*Proposal.* Constitutionally, the Governor is the governance and authorisation
institution, and its limitation is absolute: it must never override an AKI
rejection, escalate its own permissions, or conceal actions. AKI `deny`
blocks; `abstain` requires a human. Proposed T0–T4 tiers and T4 constitutional
amendment are in [../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md);
neither exists in code today.
