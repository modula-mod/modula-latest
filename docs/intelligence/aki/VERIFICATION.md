# AKI — verification

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

Truth verification, policy verification and capability verification: evaluate
factual claims against available evidence, check compliance with established
rules, and validate modules, agents, skills and proposed capabilities before
anything acts on them.

## Current implementation

AKI v0 verifies **action proposals**, deterministically.
`DeterministicAkiDecisionFabric.evaluate`
(`packages/intelligence-governance/src/aki.ts`) takes a `DecisionInput` —
mission, proposal, registration, schema validity, permission, risk,
reversibility, evidence, whether evidence is required, and policy — and
produces checks with stable reason codes:

| Check | Source | Pass / fail codes |
| --- | --- | --- |
| Schema | `schema` | `ACTION_SCHEMA_VALID` / `INVALID_ACTION_SCHEMA` |
| Registration | `deterministic` | `CAPABILITY_REGISTERED` / `CAPABILITY_UNKNOWN` (uncertain, not fail) |
| Permission | `permission` | `PERMISSION_GRANTED` / `PERMISSION_DENIED` |
| Policy | `policy` | `POLICY_ALLOWED` / `POLICY_DENIED` |
| Evidence | `evidence` | the `EvidenceState` itself |

Verdict rules, exactly as coded:

- Invalid schema, missing permission, policy denied, or financial risk →
  `deny`.
- Unregistered capability, unknown risk, `INSUFFICIENT_EVIDENCE` or
  `CONFLICTING_EVIDENCE` → `abstain`.
- Any risk other than `read_only` → `require_approval` with condition
  `HUMAN_APPROVAL_REQUIRED`.
- Otherwise → `allow`.

Risk itself is classified deterministically by family in
`packages/intelligence-governance/src/risk.ts` (`classifyActionRisk`):
financial and `dimon.` families are `financial`; unrecognised families are
`unknown` and irreversible — unknown is never safe. Decisions persist in
`intelligence_aki_decisions` (migration 056), including checks, evidence
state, conflicts, conditions and optional confidence.

Honest limits: `conflicts` is always empty, `confidence` is never set,
`allow_with_conditions` is never emitted, and no claim, document or module is
fact-verified by this code. Verification of a proposal's shape and permission
is real; verification of truth is not implemented.

## Future work

Claim verification against evidence, capability verification for modules,
agents and skills beyond registration, contradiction detection, benchmarking,
and verifier ensembles behind `DecisionEngine` (`AkiCheckSource` already
reserves `model` and `ensemble`). Every future verifier inherits the same
rules: stable reason codes, abstention over guessing, no execution authority,
and a `deny` the Governor cannot override.
