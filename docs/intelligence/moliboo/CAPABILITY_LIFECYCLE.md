# Moliboo — capability lifecycle

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

The recovered example — a Moliboo learns a new capability — is the clearest
statement of how the systems are meant to compose:

1. **Discovery** — the Moliboo identifies a potentially useful capability.
2. **GAIA analysis** — GAIA examines the capability, its requirements and
   potential applications.
3. **AKI verification** — AKI validates its claims, permissions, evidence,
   reliability and security implications.
4. **AGI governance** — the Governor determines whether the capability may be
   adopted, under which constraints and with what approval.
5. **Circuit Memory retention** — approved knowledge and associated evidence
   become available for future use.
6. **Execution** — the authorised capability becomes operational.
7. **Kaizen improvement** — performance is measured and potential improvements
   are proposed for further verification.

This is a controlled intelligence-development lifecycle rather than
unrestricted autonomous learning. Step 6, read through the current boundary,
means execution by MAR/Modula Runtime through the revalidating Command Layer —
never direct execution by GAIA or by the Moliboo.

## Current implementation

The lifecycle is not operational end to end. Verified fragments:

- Governed missions can propose, verify, authorise, approve, revalidate and
  execute two registered record families, with a Ledger
  ([../ARCHITECTURE.md](../ARCHITECTURE.md)).
- Kaizen can propose bounded, user-approved Nodus improvements from
  consent-gated friction ([../kaizen/LOOP.md](../kaizen/LOOP.md)).
- Circuit contracts and tables exist, with no retention or reuse service
  ([../circuit-memory/LIFECYCLE.md](../circuit-memory/LIFECYCLE.md)).
- Capability verification beyond registration, adoption governance and
  measured capability improvement do not exist.

No interface may present discovery-to-improvement as a working feature until
each step is real.

## Future work

Build the steps in dependency order, keeping the human visible: capability
claims with evidence, AKI capability verification, Governor adoption decisions
with approval, Circuit retention with provenance, bounded execution, and
Kaizen measurement that proposes rather than applies. A Moliboo should be able
to explain, from records, what it learned, why it was trusted, who authorised
it, and how to undo it.
