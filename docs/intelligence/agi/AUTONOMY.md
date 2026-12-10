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

Implemented in this change, not deployed by it (migration 178): T0–T4 tiers
that can only narrow the rule above, persistent objectives missions can cite
(attribution only — no scheduling, autonomous pursuit or background
execution), and revocable autonomy grants (`MODULA_INTELLIGENCE_GOVERNANCE_ENABLED`
default off for the routes and citations; tier classification itself is not
flag-gated). A cited grant is a hard budget — exact capabilities, T0 or T1 at
most, 1 to 8 steps, mandatory expiry — checked by the Governor and again
fresh at Command revalidation, so revocation stops dispatch even after
approval. A grant never makes a write, a sensitive read or an unknown action
autonomous. The tier itself is also recomputed fresh at Command revalidation
for every mission, grant or no grant: a descriptor that gains sensitivity
after authorisation parks the mission for a real approval instead of
dispatching on the stale autonomous decision, and a fresh T4 never
dispatches. There are still no autonomy levels, per-agent settings or
earned-trust scores, and `supervised` remains reserved and unused.

## Future work

Graduated autonomy, if commissioned, must specify: who grants each level, for
which capabilities and risks, on what evidence, for how long, how it is
revoked, and what the Ledger shows the person afterwards. Earned autonomy must
be earned from attributable outcomes, never from fluency or elapsed time, and
an AKI `deny` or `abstain` must narrow autonomy immediately rather than being
averaged into a score. Human oversight requirements:
[../security/HUMAN_OVERSIGHT.md](../security/HUMAN_OVERSIGHT.md).

*Implemented in this change.* T0–T4 governance tiers scale autonomy to risk,
not to verbs: reversibility, privacy sensitivity, external impact, financial
exposure, permission escalation, identity impact, data scope and uncertainty.
Reading is not automatically T0; sensitive and wide-scope reading require
approval, and T4 is classified and blocked by default. Earned autonomy,
scheduled objectives and a T4 holder remain future work. Full table:
[../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
