# Circuit Memory — lifecycle

**Status labels used on this page:** Current implementation · Future work

## Current implementation

Implemented in this change, not deployed by it, flag-gated off by default.
The contract states are `draft`, `validating`, `active`, `deprecated` and
`quarantined` (`CircuitState`, `packages/intelligence-contracts/src/domain.ts`),
and migration 177 adds a PostgreSQL transition guard identical to
`CIRCUIT_TRANSITIONS` in `packages/intelligence-governance/src/circuits.ts`:
`draft → validating|deprecated|quarantined`;
`validating → active|draft|quarantined|deprecated`;
`active → deprecated|quarantined`; `quarantined → draft|deprecated`;
`deprecated` terminal.

1. **Draft** — created by a person, with provenance: cited missions they own,
   cited claims, and the creating act itself. A denied or unjustified
   objective may sit in draft, visibly.
2. **Validating** — deterministic validation of the definition (closed shape,
   the planner denied-intent scan, known non-financial non-destructive
   families) plus live checks: cited claims exist in the same scope and are
   `validated` or `canonical` and unexpired, cited missions are still owned.
   Failure returns the Circuit to draft with reason codes in the content-free
   event audit — visible, not silent.
3. **Active** — only by an explicit human act by the owner, naming the exact
   revision, re-running validation inside the transaction. Activation
   without validation is refused; success or frequency never activates.
4. **Reuse** — active only, re-checking the definition and cited claims, then
   an ordinary draft mission through the normal mission service. It is not
   started. Every use passes GAIA, AKI, the Governor, permission, approval
   and Command checks against the live catalogue. A Circuit whose
   justification is no longer validated or canonical is refused with reason
   codes; no automatic quarantine is pretended in v1.
5. **Deprecated** — withdrawn by the owner, terminal, without rewriting the
   history of what it did.
6. **Quarantined** — immediate and owner-triggered. Active Circuits are not
   edited in place: quarantine first, and adding a revision to a quarantined
   Circuit returns it to draft with no active revision, so the new definition
   earns validation and activation again.

Deletion is hard: Circuit, revisions, provenance and reuse references go, the
content-free events (ids, states, reason codes, definition hash) remain, and
missions a reuse created stay ordinary missions under the mission rules
alone.

`quarantined` here is a Circuit state. It is not an AKI verdict, whatever the
proposed verdict language may one day decide
([../aki/VERDICT_CONTRACT.md](../aki/VERDICT_CONTRACT.md)).

## Future work

Automatic capture, Kaizen-proposed Circuits, adversarial checks beyond the
deterministic validator, automatic quarantine on claim challenge, measured
improvement, export, and product interfaces. Retention rules belong to
[../contracts/KNOWLEDGE_CONTRACT.md](../contracts/KNOWLEDGE_CONTRACT.md).
Private memory never leaks into certificates, shared workspaces or training
data by default.
