# Architecture

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

## Historical intent

Modula's intelligence architecture separates cognitive responsibilities that a
single assistant would blur: producing, proving and governing. GAIA is the
active operational intelligence that people, agents and modules interact with.
AKI — the Artificial Knowledge Incubator — determines what the system should
trust. The AGI Governor decides what should happen and whether it is
authorised. Around them sit Circuit Memory (what to retain), Kaizen (how to
improve), Nodus (what knowledge is available, locally and otherwise), the
Moliboo (the personal agent a person actually lives with), the Command Layer
and the Ledger. These are complementary systems, not interchangeable product
names. Definitions live in [GLOSSARY.md](GLOSSARY.md); provenance in
[PROVENANCE.md](PROVENANCE.md).

The recovered historical source describes GAIA broadly, including execution of
authorised actions. That broad language is recorded as history. It does not
overturn the current execution boundary below.

## Current implementation: the execution boundary

> **GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime
> executes through the revalidating Command Layer · Ledger remembers**

`docs/architecture/intelligence-architecture.md` already states that earlier
notes treating AGI or GAIA as the direct executor are superseded, and the code
implements the sharper model:

```text
USER / MODULE / SYSTEM OBJECTIVE
                │
                ▼
              GAIA             structured proposal only
                │
                ▼
               AKI             valid, registered, permitted, evidenced, safe enough?
                │
                ▼
          AGI GOVERNOR         autonomous, human-required, or blocked?
                │
                ▼
        APPROVAL (if needed)   explicit, owner-bound, expiring
                │
                ▼
         COMMAND LAYER         is this exact command still valid now?
                │
                ▼
      MAR / MODULA RUNTIME     perform the registered capability
                │
                ▼
             LEDGER            append-only record of what happened
```

Concrete references, verified 2026-12-10:

| Layer | Where it lives |
| --- | --- |
| Shared provider/privacy/tool semantics | `packages/intelligence-core` (`@modula/intelligence-core`) |
| Governed domain contracts | `packages/intelligence-contracts` — `src/domain.ts`, `src/state-machine.ts`, `src/evidence.ts` |
| Deterministic GAIA planner, AKI v0, Governor v0, Command rules, risk | `packages/intelligence-governance/src/` — `gaia.ts`, `aki.ts`, `governor.ts`, `command.ts`, `risk.ts` |
| MAR kernel | `packages/mar-runtime` (`@modula/mar-runtime`, "Modula Agent Runtime kernel") |
| Persistent server runtime and routes | `services/greenfield-api/src/intelligence/` — `routes.ts`, `service.ts`, `action-boundary.ts`, `mission-runtime-binding.ts`, `mission-runtime-store.ts`, `repository.ts` |
| Kaizen / Foundry | `services/greenfield-api/src/intelligence/kaizen/`, `.../foundry/` |
| Schema | migrations `056_gai01_governed_intelligence`, `104_nodus_kaizen`, `105_gai02_dynamic_planner`, `135_foundry_provenance` |

Authenticated mission routes live under `/v1/intelligence` (missions, start,
cancel, ledger, decisions, evidence, approvals, approve/reject, execute);
Kaizen under `/v1/intelligence/nodus/kaizen/...`; Foundry is admin-gated under
`/v1/admin/intelligence/nodus/foundry/...`. The route-by-route detail stays in
`docs/architecture/intelligence.md`; this specification does not duplicate it.

### Ownership split

Greenfield owns shared and server authority: missions, plans, proposals, AKI
decisions, Governor authorisations, approvals, the Command Layer, runtime
dispatch, evidence references, Circuit definitions and the persistent Ledger.
The native app owns device-local intelligence: local provider routing,
on-device inference and bounded offline execution. A native provider does not
become GAIA, and native may not fabricate server permissions, approvals,
shared mission state or Ledger events. See
[nodus/LOCAL_INTELLIGENCE.md](nodus/LOCAL_INTELLIGENCE.md).

### Mission lifecycle

`IntelligenceMissionStatus` and the PostgreSQL transition trigger agree
(migration 056, extended by 105 for the one GAI-02 transition
`running → awaiting_verification`):

```text
draft → planning → awaiting_verification → awaiting_authorization
                                              ├─→ running → completed
                                              ├─→ awaiting_approval → running → completed
                                              └─→ running → awaiting_verification ↺ (next step)
```

Each step of a multi-step mission is verified, authorised and revalidated
exactly like the first. Terminal states are `completed`, `failed`,
`cancelled` and `blocked`. Code identifiers keep their US spelling
(`awaiting_authorization`); prose does not rename them.

## Proposal: the constitutional framing

*Proposal / foundational intent.* [INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md)
makes the separation of cognitive powers foundational: each institution has
jurisdiction, power and limitation, and no single institution holds
unrestricted cognitive, legislative, executive and historical power. Modula
could compete at the institutional layer above models — persistent identity,
user-owned intelligence and memory, governed autonomy, knowledge provenance,
portable intelligence, verifiable execution, trustworthy third-party
capabilities, model independence — if implemented consistently. The proposed
name "Modula Constitutional Intelligence Architecture (MCIA)" is an open
decision, not an adopted product name. Institutions are responsibilities, not
a claim about the current production topology.

## Proposal

- The `PASS | DENY | ABSTAIN | QUARANTINE` verdict standardisation. Not
  adopted; see [aki/VERDICT_CONTRACT.md](aki/VERDICT_CONTRACT.md).
- Any future model-backed planner, verifier ensemble or deliberation service
  must enter through the existing provider-neutral interfaces
  (`GaiaPlanner`, `DecisionEngine`) without moving the execution boundary.

## Future work

Full knowledge incubation and deliberation, a working Claims Graph, a Circuit
Memory service with governed promotion and reuse, persistent Governor
objectives and controlled evolution, and the end-to-end capability-learning
lifecycle in [moliboo/CAPABILITY_LIFECYCLE.md](moliboo/CAPABILITY_LIFECYCLE.md)
are not operational today. [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)
states precisely what exists.

Proposed T0–T4 risk-based governance tiers and the AKI knowledge lifecycle are
likewise proposal and future work, specified in
[INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md) and
[contracts/KNOWLEDGE_CONTRACT.md](contracts/KNOWLEDGE_CONTRACT.md). Neither
replaces `ActionRisk` or the live AKI verdict contract by documentation.
