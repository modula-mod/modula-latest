# AGI Governor — authorisation

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

Prose in this specification uses "authorisation". Code identifiers keep their
own spelling: `GovernorAuthorization`, `authorization`,
`awaiting_authorization`, `intelligence_governor_decisions.authorization_state`.
Neither spelling renames the other.

## Historical intent

Authorisation decides whether verified actions may proceed, under which
constraints and with what approval. It is separate from verification (AKI asks
whether a proposal is trustworthy) and from execution (MAR and the Modula
Runtime perform it). Collapsing any two of those questions into one system is
how governed intelligence becomes ungoverned.

## Current implementation

- One authorisation covers one exact proposal and exactly its capability, or
  no capability when blocked (`packages/intelligence-governance/src/governor.ts`).
  There is no batch, standing or inherited authorisation in the governed path.
- Authorisation rests on a named AKI decision (`akiDecisionId`, plus the
  `AKI_DECISION:<id>` constraint). An authorisation without its AKI decision
  is not a thing the code can produce.
- `human_required` means a current, owner-bound, expiring approval must exist
  before dispatch. Approvals expire 24 hours after request
  (`APPROVAL_EXPIRY_MS` in `packages/mar-runtime/src/runtime.ts`); PostgreSQL
  permits only `pending → approved|rejected|expired|cancelled` (migration 056).
- Authorisation is rechecked, not trusted: the Command Layer verifies
  proposal/authorisation identity, allowed capability, current permission,
  workspace access, schema, approval currency and execution state immediately
  before execution (`assertCommandBoundary`).
- Ownership is checked before any mission-scoped read or write; routes do not
  reveal whether a foreign mission's evidence, Ledger, approvals or execution
  exists. UUID entropy is not authorisation.

## Future work

Policy-versioned authorisation, batch approval modes with honest per-item
visibility, knowledge-promotion authorisation, and lifecycle authorisation
for intelligence versions. Each must keep the current properties: exact scope,
named evidence, expiry, revalidation at the boundary, and an append-only
record. See [../security/PERMISSION_MODEL.md](../security/PERMISSION_MODEL.md).

*Proposal.* Under the T0–T4 tiers, authorisation rigour scales from existing
permissions (T0) to independent review and explicit authority for
constitutional change (T4). Intelligence operates through explicit, revocable
delegated authority; legal, safety or platform constraints on delegation must
be explicit and auditable, never silent model discretion. See
[../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
