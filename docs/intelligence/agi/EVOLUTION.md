# AGI Governor — controlled evolution

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

Controlled evolution: govern improvements and new capabilities, maintain
persistent cognitive identity and objectives, and manage intelligence
versions, deployment and rollback. The word that matters is "controlled".
Modula's intelligence is intended to improve the way its products do — offered,
measured and reversible — not to rewrite itself behind anyone's back.

## Current implementation

No controlled-evolution runtime exists in the Governor. Governor v0 authorises
single proposals and remembers nothing between missions. The improvement
machinery that does exist lives elsewhere and is deliberately bounded:

- **Kaizen** (migration 104): consent-gated friction, deterministic proposals,
  user approval, bounded application. No autonomous retraining; no autonomous
  code, policy or prompt changes. See [../kaizen/LOOP.md](../kaizen/LOOP.md).
- **Foundry Stage 0** (migration 135): provenance, sealed runs, review packs
  and frozen promotion gates. Nothing trains a model. See
  [../foundry/FOUNDRY.md](../foundry/FOUNDRY.md).
- **GAI-01/GAI-02**: no autonomous code, policy or prompt changes; no
  deployment or merge; no automatic Circuit selection
  (`docs/architecture/intelligence.md`).

Identity continuity likewise exists only in narrower forms — a Moliboo's
Genesis identity, an account's missions and Ledger — not as a Governor
responsibility maintaining persistent cognitive identity.

## Future work

A controlled-evolution system must be specified with, at minimum:

1. Proposals, not self-modification: every improvement arrives as a verifiable
   proposal with evidence and a measured expectation.
2. AKI verification and Governor authorisation, with human approval scaled to
   risk; the Governor may not approve widening its own permissions.
3. Versioned everything, with rollback that is tested rather than asserted.
4. Evaluation gates that can fail, including thresholds set by a person, not
   invented by the system being evaluated.
5. An append-only record of what changed, why, on whose authority, and how to
   undo it.

Until then, "self-improving" must not appear in any Modula intelligence claim
without the words "consent-gated, user-approved and bounded" being literally
true of the thing described.
