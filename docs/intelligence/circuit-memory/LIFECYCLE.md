# Circuit Memory — lifecycle

**Status labels used on this page:** Current implementation · Future work

## Current implementation

The contract states are `draft`, `validating`, `active`, `deprecated` and
`quarantined` (`CircuitState`, `packages/intelligence-contracts/src/domain.ts`;
the same set in the migration 056 check constraint). Revisions are versioned
rows with a JSONB definition and a creating user; a card may point at one
active revision. That is the whole of it: no code transitions a Circuit
between states, because no Circuit service exists.

`quarantined` here is a Circuit state. It is not an AKI verdict, whatever the
proposed verdict language may one day decide
([../aki/VERDICT_CONTRACT.md](../aki/VERDICT_CONTRACT.md)).

## Future work

The lifecycle a real service must implement, with no step skippable by success
or frequency:

1. **Draft** — proposed from a mission, a person or Kaizen, with provenance:
   which missions, evidence and outcomes justify retaining this?
2. **Validating** — AKI verification of the definition, its capabilities,
   permissions and evidence; adversarial checks where the Circuit will act
   rather than merely inform.
3. **Active** — only by Governor-authorised promotion, with human approval
   where risk requires it. Activation names the exact revision.
4. **Reuse** — an active Circuit still passes AKI, Governor, permission,
   approval and Command checks on every use. Retained does not mean trusted
   forever, and a Circuit may never carry permissions its user no longer has.
5. **Deprecated** — superseded by a newer revision or withdrawn by the user,
   without rewriting the history of what it did.
6. **Quarantined** — isolated immediately when evidence, safety or correctness
   is in doubt, visibly, pending investigation.

User controls are part of the lifecycle, not a settings afterthought: inspect,
correct, deactivate, export and delete, with private memory never leaking into
certificates, shared workspaces or training data by default. Retention rules
belong to [../contracts/KNOWLEDGE_CONTRACT.md](../contracts/KNOWLEDGE_CONTRACT.md).
