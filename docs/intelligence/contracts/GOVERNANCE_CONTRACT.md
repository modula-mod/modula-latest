# Governance contract

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

- `AkiDecision` — verdict (`allow | allow_with_conditions | require_approval |
  deny | abstain`), risk, reversibility, checks with stable reason codes,
  evidence, evidence state, conflicts, conditions, optional confidence.
- `GovernorDecision` — `authorization`
  (`autonomous | supervised | human_required | blocked`; `supervised` reserved
  and unused), allowed capabilities (exactly one, or none when blocked),
  constraints, and the `akiDecisionId` it rests on.
- `IntelligenceApproval` — owner-bound, expiring (24 hours), with PostgreSQL
  permitting only `pending → approved|rejected|expired|cancelled`.
- `assertCommandBoundary` revalidation immediately before execution, and the
  append-only Ledger. Migrations 056 and 105; packages
  `intelligence-contracts`, `intelligence-governance`, `mar-runtime`.

Invariants enforced today: AKI `deny` blocks; `abstain` requires a human;
financial blocks; unknown is never autonomous; authorisation is exact-scope;
earlier checks never substitute for Command Layer revalidation.

Implemented in this change, not deployed by it (migration 178):
`GovernanceTier`, `TierInputs` and `TierDecision`
(`packages/intelligence-contracts/src/governance-tiers.ts`), the tier and
policy version on Governor decisions, `IntelligenceObjective` and
`AutonomyGrant`. Tiers and grants only narrow; T4 is blocked by default; a
grant names exact capabilities at T0 or T1 with a step budget and mandatory
expiry, is revocable, and is re-checked fresh at Command revalidation. The
tier is recomputed fresh there too, for every mission: a fresh T2/T3 without
a current approval parks for approval rather than dispatching on a stale
autonomous decision, a fresh T4 blocks outright, and the unchanged
`assertCommandBoundary` still refuses blocked, unpermitted or unregistered
proposals before any approval is requested. These records are unrelated to
signing or publication authorisation.

## Proposal

- The T4 constitutional amendment process: independent review, explicit
  authority, recorded rationale, migration and compatibility analysis, audit
  trail. T0–T4 classification itself is implemented in this change, with T4
  blocked by default. See
  [../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
- The `PASS | DENY | ABSTAIN | QUARANTINE` verdict language. Not adopted; see
  [../aki/VERDICT_CONTRACT.md](../aki/VERDICT_CONTRACT.md).
- Delegated authority beyond the narrowing-only autonomy grant implemented in
  this change. Legal, safety or platform constraints on any wider delegation
  must be explicit and auditable, never silent model discretion.

## Future work: requirements

- The Governor must never override an AKI rejection, escalate its own
  permissions, or conceal actions — in every future version, not only v0.
- Policy is versioned, and every decision names the policy version it rests on.
- Autonomy is delegated, bounded and revocable; revocation takes effect at the
  Command Layer immediately, not at the next convenient cycle.
- Kaizen proposes; it cannot silently modify constitutional restrictions,
  identity-continuity rules or user-sovereignty boundaries.
- Governance records are append-only in fact and authority, erasure-aware in
  private content.
