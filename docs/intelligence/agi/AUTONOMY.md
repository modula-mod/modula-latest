# AGI Governor — autonomy

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

## Historical intent

Autonomy management: establish how independently agents may operate, per
objective, capability, risk and context — and be able to narrow it again.
Autonomy in Modula is granted, bounded and revocable. It is never a personality
trait of an agent and never something an agent negotiates for itself.

## Current implementation

Autonomy today is a single, narrow, deterministic rule. A proposal runs
`autonomous` only when AKI returned `allow` and the risk is `read_only`
(`packages/intelligence-governance/src/governor.ts`). Everything else is
`human_required` or `blocked`:

- Unknown is not safe and is never autonomous.
- Financial is always blocked; no signing, wallet or transaction submission
  exists in the governed path.
- Reversible writes, irreversible writes, external side effects and
  privileged actions all require a human.
- AKI `abstain` always requires a human and cannot silently degrade to
  autonomous execution.
- Budgets bound even autonomous work: 8 steps, 32 iterations, 30 seconds in
  MAR, with each step re-verified and re-authorised.

There are no autonomy levels, per-agent settings, earned-trust scores or
standing grants in the governed path. `supervised` is reserved in the contract
and unused.

## Future work

Graduated autonomy, if commissioned, must specify: who grants each level, for
which capabilities and risks, on what evidence, for how long, how it is
revoked, and what the Ledger shows the person afterwards. Earned autonomy must
be earned from attributable outcomes, never from fluency or elapsed time, and
an AKI `deny` or `abstain` must narrow autonomy immediately rather than being
averaged into a score. Human oversight requirements:
[../security/HUMAN_OVERSIGHT.md](../security/HUMAN_OVERSIGHT.md).

*Proposal.* T0–T4 governance tiers would scale autonomy to risk, not to verbs:
reversibility, privacy sensitivity, external impact, financial exposure,
permission escalation, identity/relationship impact, data scope and
uncertainty. Reading is not automatically T0; sensitive reading can escalate.
No tier system exists in code today. Full table:
[../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
