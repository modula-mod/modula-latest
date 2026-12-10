# Human oversight

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

## Historical intent

The Governor requires approval when necessary, and the user remains sovereign:
knowledge is earned, authority is delegated, actions are accountable, identity
is persistent. Oversight is not a compliance layer over autonomy; autonomy is
what a person delegates, explicitly and revocably.

## Current implementation

- Only AKI `allow` plus `read_only` runs autonomously. Reversible writes,
  irreversible writes, external side effects, privileged and unknown risks all
  require a human; AKI `abstain` always requires a human; `deny` and financial
  block outright (`packages/intelligence-governance/src/governor.ts`).
- Approvals are explicit, owner-bound and expiring (24 hours), with a
  cross-mission approvals queue (`GET /v1/intelligence/approvals`, oldest
  first) and immutable approval events in the Ledger.
- A blocked outcome is a normal, visible result, not an error to retry around.
- Kaizen improvements require user approval per proposal; consent switches
  default off. Foundry review packs require human sign-off, and two gate
  thresholds remain deliberately unset human decisions.
- The Ledger makes oversight retrospective as well as prospective: what was
  proposed, verified, authorised, approved, executed and recorded, per mission.

## Proposal

Implemented in this change, not deployed by it: T0–T4 tiers formalise the
scaling and can only narrow autonomy. Sensitive and wide-scope reading now
require approval, uncertainty escalates, and T4 is blocked by default because
no authority holder exists; independent review with explicit T4 authority
remains a founder decision. Revocable autonomy grants bound a cited mission
and are re-checked at Command revalidation, where the tier is also
recomputed fresh for every mission: sensitivity that appears after
authorisation asks the person rather than running on the stale decision. See
[../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).

## Future work

Oversight interfaces that show evidence, risk, scope and reversibility in
plain language; batch decisions without hiding per-item facts; delegation and
revocation controls; and periodic review of what autonomy actually did.
Oversight fatigue is a security failure: if everything asks, nothing is really
approved. The answer is honest risk scaling, never silent widening.
