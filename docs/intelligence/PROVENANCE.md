# Provenance

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

This page records where the definitions came from, so that recovered history,
new recommendations and verified code are never confused with one another.

## Historical intent: the recovered definitions

The canonical definitions in this specification were supplied by Andrei on
2026-12-10. The source states that the original definitions were recovered
from architectural discussions dating back to February 2026, and that
**AKI — Artificial Knowledge Incubator** was explicitly established on
**9 February 2026**. The responsibilities reflect those historical
discussions, particularly the later architectural direction from September
2026.

Recovered as historical intent:

- AKI as a cognitive institution for verification, validation, deliberation,
  knowledge incubation and epistemic governance — and the explicit list of
  what AKI is not.
- GAIA as the operational intelligence (understanding, reasoning, planning,
  generation, context and agent intelligence), including the source's broader
  execution language, which is recorded as history and does not overturn the
  current boundary.
- The AGI Governor as governance of increasingly capable intelligence, with
  the explicit disclaimer that Modula's AGI does not claim achieved
  human-level AGI, and the prohibitions on overriding AKI, self-escalation
  and concealment.
- The short form "GAIA produces. AKI proves. AGI governs.", the fundamental
  questions, the wider ecosystem list, and the example capability-learning
  lifecycle.

No established, founder-confirmed expansion of **GAIA** was recovered, and
none was found in the checked repository documents. This specification
invents none. If a full name exists, it is an open decision
([OPEN_DECISIONS.md](OPEN_DECISIONS.md)), not a gap for an author to fill.

## Proposal: what the source recommended, rather than recovered

Two parts of the supplied source are new recommendations, not recovered
historical contracts:

1. The AKI verdict standardisation `PASS | DENY | ABSTAIN | QUARANTINE`.
   The live contract is different; see
   [aki/VERDICT_CONTRACT.md](aki/VERDICT_CONTRACT.md).
2. The `docs/intelligence/` documentation structure. This specification
   adopts it as a base, with the additions recorded in
   [README.md](README.md). Adopting a documentation tree adopts no code
   contract.

## Proposal: the constitutional architecture

On 2026-12-10 Andrei also shared a constitutional-architecture proposal and
instructed that it be folded into this specification with corrections,
status-labelled where it is not implemented. It contributes the separation of
cognitive powers as a foundational principle, the institution
jurisdiction/power/limitation table, ten constitutional principles, AKI
knowledge lifecycle management and epistemic status, T0–T4 governance tiers,
model-independent Moliboo identity, institutional-layer positioning, the
mission sentence, and the proposed name "Modula Constitutional Intelligence
Architecture (MCIA)".

Corrections applied while folding it in, so the proposal never weakens a
canonical rule: the Governor must never override an AKI rejection, escalate
its own permissions or conceal actions (not merely avoid silent bypass);
Command Layer revalidation is explicit; the knowledge lifecycle carries scope
and kind and is not the live verdict contract; tiers are risk-based, not
verb-based; Ledger accountability must coexist with privacy and erasure; the
constitution stays small and T4-amendable; model-independent identity needs
continuity evidence; user sovereignty means explicit, revocable delegation
with explicit, auditable constraints. MCIA remains a proposed name and open
decision.

## Current implementation: what was verified, and how

The supplied source did not verify current implementation against the
repositories. Implementation claims in this specification were verified
separately on 2026-12-10 against `modula-latest` main
`8832137cff481a7f71eb26ab57ed8feecd23d325`, principally:

- `docs/architecture/intelligence-architecture.md`, `intelligence.md`,
  `intelligence-security.md`, `local-intelligence.md`,
  `intelligence-phases.md`, `intelligence-protocol.md`
- `packages/intelligence-contracts`, `packages/intelligence-governance`,
  `packages/intelligence-core`, `packages/mar-runtime`
- `services/greenfield-api/src/intelligence/` including `kaizen/` and
  `foundry/`
- migrations `056_gai01_governed_intelligence`, `104_nodus_kaizen`,
  `105_gai02_dynamic_planner`, `135_foundry_provenance`
- `docs/nodus/KAIZEN.md`, `docs/nodus/FOUNDRY.md`, `docs/nodus/BACKUP.md`,
  `docs/moliboo/GENESIS.md`, and the Nodus/Moliboo server domains they name
- known "GAIA executes" references in tooling, CLI and MCP docs and code
  (recorded in [OPEN_DECISIONS.md](OPEN_DECISIONS.md))

Before this specification, no `docs/intelligence/` tree existed in
`modula-latest`, and no repository document expanded AKI as the Artificial
Knowledge Incubator. That absence is why this specification exists.

## Future work

Provenance is a living obligation: when a proposal is adopted, a system is
built, or a definition is deliberately changed, this page and
[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) are updated in the same
change, with the date and the evidence. Silent drift between history and code
is the failure this page exists to prevent.
