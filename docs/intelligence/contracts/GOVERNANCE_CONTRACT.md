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

## Proposal

- T0–T4 risk-based governance tiers, with T4 reserved for constitutional
  change: independent review, explicit authority, recorded rationale,
  migration and compatibility analysis, audit trail. See
  [../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
- The `PASS | DENY | ABSTAIN | QUARANTINE` verdict language. Not adopted; see
  [../aki/VERDICT_CONTRACT.md](../aki/VERDICT_CONTRACT.md).
- Delegated-authority records as first-class governance objects: who delegated
  what, for which capabilities, risks and scopes, until when, and how it is
  revoked. Legal, safety or platform constraints on delegation must be
  explicit and auditable, never silent model discretion.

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
