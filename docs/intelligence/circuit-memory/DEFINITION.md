# Circuit Memory — definition

**Status labels used on this page:** Historical intent · Current implementation · Future work
**Question:** What should we retain?

## Historical intent

Circuit Memory is persistent, structured and reusable cognitive memory — in the
layer map's shorthand, learned muscle memory. A Circuit is a retained,
governed way of doing something: not a transcript, not a pile of embeddings,
and not whatever a model happens to remember. Approved knowledge and its
evidence become available for future use because a governed decision retained
them.

Private by default and user-controlled: memory a person cannot inspect,
correct or withdraw is not their memory in any sense Modula should claim.

## Current implementation

Schema and contracts only. There is no Circuit Memory service.

- `CircuitCard`, `CircuitRevision`, `CircuitExecutionReference` and
  `CircuitState` (`draft | validating | active | deprecated | quarantined`) in
  `packages/intelligence-contracts/src/domain.ts`.
- Tables `intelligence_circuits` and `intelligence_circuit_revisions` in
  migration 056: versioned, scoped by owner and optional workspace, with an
  optional active revision.
- The one behavioural rule already enforced by absence and stated in
  `docs/architecture/intelligence.md`: a successful mission never automatically
  activates a Circuit, and Circuits remain subject to AKI, Governor,
  permission, approval and Command checks.
- No server service, route, promotion path or reuse path was found in the
  checked packages; the contracts are referenced by schema/types and tests.

Do not confuse Circuit Memory with Nodus memory (on-device personal memory,
with consent-gated Kaizen mirrors and encrypted backup) or with the Ledger
(what happened). Circuit Memory is what the system is authorised to reuse.

## Future work

The service itself: capture, validation, promotion, retrieval, deprecation and
quarantine, with user controls. Requirements are in [LIFECYCLE.md](LIFECYCLE.md).
