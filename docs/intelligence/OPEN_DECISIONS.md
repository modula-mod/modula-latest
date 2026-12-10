# Open decisions

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

Decisions that still belong to Andrei. This specification records them; it
does not decide them by documentation alone. Each entry states the current
truth, the question, and a recommendation where one is honest to give.

## 1. The execution boundary, permanently

*Current implementation.* GAIA proposes; AKI verifies; the Governor
authorises; MAR/Modula Runtime executes through the revalidating Command
Layer; the Ledger remembers.

*Historical intent.* The recovered source describes GAIA more broadly,
including execution of authorised actions.

**Question:** does the canonical specification keep the current boundary
permanently, or deliberately redefine GAIA as owning runtime execution?
**Recommendation:** keep the current boundary. It is what the code enforces,
and the separation is the security model, not an implementation detail.

## 2. AKI verdict language

*Current implementation.* `allow | allow_with_conditions | require_approval |
deny | abstain` in `packages/intelligence-contracts/src/domain.ts` and
migration 056. AKI v0 never emits `allow_with_conditions`.

*Proposal.* Standardise on `PASS | DENY | ABSTAIN | QUARANTINE`.

**Question:** adopt the proposed language, and if so, how does it map to or
migrate the five-verdict contract — including `require_approval`, which has no
obvious equivalent, stored decisions, and every client that reads them?
**Recommendation:** decide the mapping before any rename; a documentation-only
rename would make the docs lie about the code. See
[aki/VERDICT_CONTRACT.md](aki/VERDICT_CONTRACT.md).

## 3. Whether GAIA has a full name

*Current implementation / historical intent.* No founder-confirmed expansion
of GAIA was recovered or found in the checked repository documents.

**Question:** does GAIA have a founder-confirmed full name? Until Andrei says
so, GAIA is simply GAIA, and no author, agent or interface may invent an
expansion.

## 4. Superseded "GAIA executes" strings in code

*Current implementation.* Documentation wording was aligned with the current
boundary in the change that introduced this specification. The packages-only
boundary-strings change then aligned the two tooling code surfaces, with
tests asserting the canonical words and the absence of the superseded ones:

- `packages/modula-cli/src/cli.ts` — the readiness checklist and the
  intelligence-layers text now state: GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime executes through the revalidating Command Layer · Ledger remembers.
- `packages/greenfield-mcp/src/index.ts` — `intelligenceModelPhrase` is that
  same canonical boundary, the layer roles no longer describe GAIA as
  executing, and the Claims Graph catalogue line is labelled future work
  because no Claims Graph service exists yet.

That change was deliberately scoped to packages and docs. Superseded
strings were found outside that scope and were not silently swept into it:

- `src/features/product/screens/IntelligenceHubScreen.tsx`
- `src/features/product/data/intelligenceLayers.ts`
- `src/features/product/data/boardWidgets.ts`
- `src/features/product/data/productCatalogue.ts`
- `src/features/marketplace/data/catalog.ts`
- `.cursor/skills/modula-architecture/SKILL.md`

No superseded string was found in the API source
(`services/greenfield-api/src`).

**Question:** approve a separate app-surface follow-up to align the remaining
strings above (and any tests that assert them) with the canonical boundary?
**Recommendation:** yes, as its own reviewed change, because those surfaces
are user-visible and deserve their own check rather than a ride-along edit.

## 5. Contract values that exist but are never produced

*Current implementation.* `allow_with_conditions` (AKI), `supervised`
(Governor), non-empty AKI `conflicts`, AKI `confidence`, and
`CONFLICTING_EVIDENCE` from the evidence helper are all in the contracts but
not produced by the v0 implementations. Note a sharp edge: `GovernorV0` maps
a read-only verdict other than `allow` — including a hypothetical
`allow_with_conditions` — to `blocked`.

**Question:** are these reserved for named future phases, or should some be
removed before clients depend on them? **Recommendation:** keep them reserved,
but require the first producer of each to arrive with its Governor/Command
semantics and tests in the same change.

## 6. When AKI may require evidence

*Current implementation.* GAI-02 supplies real descriptor evidence, but
evidence is supplied, never required: AKI must not abstain a valid read for
lack of it (`docs/architecture/intelligence.md`).

**Question:** should AKI ever require evidence, for which risks or knowledge
claims, and with what failure behaviour? This is a policy decision, not a
refactor. See [aki/EVIDENCE.md](aki/EVIDENCE.md).

## 7. Foundry's two unset thresholds

*Current implementation.* `structured_correctness` and `false_premise` have
deliberately null thresholds in
`services/greenfield-api/src/intelligence/foundry/gates.ts`; an evaluation
with any undecided gate can never verdict `pass`.

**Question:** the numeric thresholds. Already recorded as decisions for Andrei
in the code; listed here so the specification's decision list is complete.

## 8. Sequencing the unbuilt systems

*Future work.* Knowledge incubation and deliberation, the Claims Graph, a
Circuit Memory service, persistent Governor objectives and controlled
evolution, and a model-backed planner behind `GaiaPlanner` are all unbuilt.

**Question:** their order, and which of them must exist before any of them is
described to users as more than a preview. **Recommendation:** evidence and
provenance first; nothing that learns or promotes before the system can say
why it trusts what it learned.

## 9. The constitutional proposal

*Proposal.* [INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md) was
folded in on Andrei's instruction, with corrections, status-labelled where not
implemented. Still to decide explicitly:

- Whether "Modula Constitutional Intelligence Architecture (MCIA)" becomes an
  adopted name. Today it is a proposed name only, not a product name or
  marketing claim.
- Whether the ten principles are adopted as constitutional law with the T4
  amendment process, and who holds T4 authority.
- T0–T4 risk-based tiers are implemented in this change (migration 178,
  narrowing only, sensitive and wide-scope reading escalate, T4 blocked by
  default), which narrows this decision without deciding it: the MCIA name,
  T4 authority and the amendment process above remain Andrei's.
- The knowledge lifecycle's kinds, scopes, retention and promotion rules, and
  its relationship to Circuit Memory and the Claims Graph.
- Erasure-aware Ledger design: tombstones, retention, redaction and possibly
  cryptographic erasure.
- Moliboo continuity evaluations required before any model/provider change may
  claim identity is unchanged.

**Recommendation:** adopt the principles and amendment discipline first; build
tiers, lifecycle and continuity testing as separately reviewed systems, never
as renames of current contracts.

## 10. Merge and adoption

This specification was commissioned as a documentation-only pull request.
Merging it, and adopting any proposal inside it, each need their own explicit
decision. Nothing here authorises code, contract, migration, deployment or
production changes.
