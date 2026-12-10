# Principles

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

These are the non-negotiables. A design that needs an exception to one of them
needs an explicit decision recorded in [OPEN_DECISIONS.md](OPEN_DECISIONS.md),
not a quiet workaround.

## Historical intent

1. **Intelligence must be capable of questioning itself before being trusted
   to act.** That is why AKI exists as a separate responsibility.
2. **GAIA produces. AKI proves. AGI governs.** A short form for the
   responsibilities, never a licence to blur the execution boundary.
3. **No system grants itself permission.** GAIA may propose an action; it must
   not independently authorise it or bypass AKI verification. The Governor
   must never override an AKI rejection, escalate its own permissions, or
   conceal actions from the governance system.
4. **Uncertainty is a first-class answer.** Abstaining is correct behaviour
   when a reliable conclusion cannot be established; it is not a failure to
   be smoothed over.
5. **Ambition is labelled.** Historical intent, current implementation,
   proposal and future work are kept separate in every document, interface
   and claim. Preview surfaces may explain layers; they must not fake them.

## Current implementation

Items 1–8 below are enforced in code today, not merely intended. Item 9 is
current documentation and product-language discipline, not code enforcement:

1. **Content and model output are data, not authority.** Capabilities,
   permissions, policy, approval and authorisation are never derived from
   records, documents, objectives or model responses. See
   [security/TRUST_BOUNDARIES.md](security/TRUST_BOUNDARIES.md).
2. **Registered capabilities only.** GAIA may select only advertised action
   descriptors; the governed server boundary executes only `record.query`
   and `record.create` today (`EXECUTABLE_FAMILIES` in
   `services/greenfield-api/src/intelligence/action-boundary.ts`). No shell,
   JavaScript evaluation, raw SQL, filesystem, SSH, Docker, arbitrary HTTP or
   unrestricted provider tool is exposed.
3. **AKI deny blocks; AKI abstain requires a human.** `GovernorV0` maps `deny`
   (and financial risk) to `blocked` and `abstain` to `human_required`. The
   invariant "AKI deny → autonomous" is impossible in the policy.
4. **Unknown is not safe.** Unknown capability or unknown risk is never
   autonomous.
5. **Earlier checks never substitute for revalidation.** The Command Layer
   rechecks identity, capability, permission, workspace access, schema,
   approval and execution state immediately before execution
   (`assertCommandBoundary`).
6. **Every consequential action is attributable.** The Ledger is append-only;
   PostgreSQL rejects `UPDATE` and `DELETE` (migration 056). Secrets-shaped
   payload keys are redacted before persistence.
7. **Success never promotes itself.** A successful mission never automatically
   activates a Circuit. Kaizen never retrains, and Foundry does not train
   models until provenance, review packs and evaluation gates exist.
8. **`local-only` means local-only.** No silent network fallback; failure is
   explicit. See [nodus/LOCAL_INTELLIGENCE.md](nodus/LOCAL_INTELLIGENCE.md).
9. **Identity, not profile (language discipline, not code enforcement).**
   Product language for a person or identity is "identity". Code identifiers
   and routes are preserved verbatim until a code change, not a document,
   renames them.

## Proposal: constitutional principles

[INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md) states ten
constitutional principles — user sovereignty, separation of powers, knowledge
is not truth by default, capability is not permission, confidence is not
evidence, autonomy is delegated, identity is model-independent, accountability
is mandatory, improvement is governed, uncertainty is legitimate. They are
foundational specification principles, small and explicitly amendable at T4;
they do not turn every design preference into constitutional law, and the
systems they govern remain status-labelled page by page.

## Proposal

- Standardising AKI verdict language on `PASS | DENY | ABSTAIN | QUARANTINE`
  is a proposal requiring an explicit migration decision. Documentation alone
  never renames a live contract.

## Future work

The same principles must bind the systems that do not exist yet: a Claims
Graph must carry provenance or carry nothing; Circuit Memory promotion must
pass AKI, the Governor, permission, approval and Command checks; controlled
evolution must remain controlled, measured and reversible, with human
oversight that cannot be routed around. See
[security/HUMAN_OVERSIGHT.md](security/HUMAN_OVERSIGHT.md).
