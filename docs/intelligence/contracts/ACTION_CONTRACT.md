# Action contract

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

The live action contract is the governed mission domain in
`packages/intelligence-contracts/src/domain.ts`, persisted by migration 056 and
extended by 105:

- `IntelligenceMission` and `IntelligenceMissionStatus`, with transitions
  enforced in `state-machine.ts` and PostgreSQL alike.
- `GaiaPlan` / `GaiaPlanStep` / `ModulaActionProposal`: family, capability,
  optional module and action identity, input, `requestedBy: 'gaia'`, optional
  idempotency key.
- `GaiaAvailableAction`: the advertised catalogue descriptor, including
  declared collection fields the planner may fill and nothing else.
- `ActionRisk` and `Reversibility`, classified deterministically by family in
  `packages/intelligence-governance/src/risk.ts`. Unknown families are
  `unknown` and irreversible.
- `IntelligenceExecution` and `IntelligenceArtifact`, with one execution row per
  proposal and durable idempotency for mutations.
- Executable families today: `record.query` and `record.create` only
  (`services/greenfield-api/src/intelligence/action-boundary.ts`). Registered
  capabilities only; no shell, eval, raw SQL, filesystem, SSH, Docker or
  arbitrary HTTP.

Routes: `/v1/intelligence/missions` and its start, cancel, ledger, decisions,
evidence, approvals and execute sub-routes. Detail stays in
`docs/architecture/intelligence.md`.

## Proposal

Governance tiers T0–T4 ([../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md))
would sit above `ActionRisk`, not replace it silently. Tiers are risk-based,
not verb-based: reversibility, privacy sensitivity, external impact, financial
exposure, permission escalation, identity/relationship impact, data scope and
uncertainty. Sensitive reading can escalate well above T0. Adopting tiers
requires reconciling them with `ActionRisk`, AKI verdicts and Governor
authorisation in code and tests — a decision, not a documentation edit.

## Future work: requirements

- Every new capability declares family, schema, permissions, risk inputs,
  reversibility, idempotency behaviour and evidence it can supply, before it
  can be advertised.
- Capability is not permission: registration makes an action proposable, never
  authorised.
- Cross-step data flow, if built, must type and bound what a step may consume;
  a previous step's output is content, not authority.
- Consequential actions remain attributable, reversible where possible, and
  user-visible in the Ledger.
