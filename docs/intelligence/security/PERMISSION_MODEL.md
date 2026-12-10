# Permission model

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

- **Capability is not permission.** A registered, advertised capability is
  proposable. Permission is checked by AKI (`PERMISSION_GRANTED` /
  `PERMISSION_DENIED`), rechecked by the Command Layer immediately before
  execution, and independently enforced by the module record runtime
  (installation, collection declaration, account ownership, permission).
- **Exact scope.** A Governor authorisation allows exactly one proposal's
  capability, or none when blocked. No standing, batch or inherited
  authorisation exists in the governed path.
- **Ownership first.** Every mission has a non-null owner and an optional
  organisation-backed workspace. Routes do not reveal whether a foreign
  mission's evidence, Ledger, approvals, proposals or execution exists. UUID
  entropy is not authorisation.
- **Approval is not permission.** A human approval covers one owner, proposal,
  state and lifetime (24 hours), and is revalidated at dispatch.
- **Revocation is immediate in effect.** Because permission and workspace
  access are rechecked at the Command Layer, a permission revoked after
  authorisation still stops execution.
- **No self-escalation.** The Governor must never escalate its own permissions,
  override an AKI rejection, or conceal actions. GAIA cannot authorise itself;
  AKI cannot grant execution authority; MAR cannot exceed the authorised scope.

## Proposal

Explicit delegated-authority records and T0–T4 tiers
([../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md)): intelligence
operates through explicit, revocable delegated authority, with permission
escalation itself treated as a risk factor that raises the tier. Any legal,
safety or platform constraints that limit delegation must be explicit and
auditable, never silent model discretion.

## Future work

Per-capability and per-scope delegation interfaces a person can understand,
workspace and organisational authority, third-party capability permissions, and
permission history in the Ledger. Requirements: least scope by default,
expiry, immediate revocation at the boundary, and no permission ever derived
from content, confidence or elapsed trust alone.
