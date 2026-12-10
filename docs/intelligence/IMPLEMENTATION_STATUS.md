# Implementation status

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work
**Verified:** 2026-12-10 against `modula-latest` main `8832137cff481a7f71eb26ab57ed8feecd23d325`

This is the single status table for the specification. "Exists" means verified
in code, routes, migrations or contracts in this repository. It does not mean
deployed, device-accepted or product-complete; those are separate gates.

## Current implementation, system by system

| System | What exists now | What must not be claimed yet |
| --- | --- | --- |
| **GAIA** | Provider-neutral `GaiaPlanner` interface (`packages/intelligence-contracts/src/domain.ts`); GAI-01 `DeterministicTestPlanner` fixtures and GAI-02 `DynamicPlanner` (`dynamic-deterministic-v0`, `packages/intelligence-governance/src/gaia.ts`): deterministic planning over advertised capabilities, denied-intent scan first with explicit declined reason codes, at most 8 steps (`MAX_DYNAMIC_PLAN_STEPS`), no model call in the governed path, no cross-step data flow, no invented record content. The plan-validation boundary (`packages/intelligence-governance/src/plan-validation.ts`) checks every planner's output in MAR's planning phase before persistence — exact catalogue match or the single named declined step, invalid plans blocked with Ledger reason codes and zero executions. `ModelGaiaPlanner` (`packages/intelligence-governance/src/model-planner.ts`) is a strict structured-proposal parser behind an injected completion port, descriptors only, closed JSON, decline on any failure; model-backed planning remains **not wired**. | A general reasoning/generation runtime, autonomous tool intelligence, a wired model-backed planner, or a direct executor. No founder-confirmed GAIA expansion is known. |
| **AKI — Artificial Knowledge Incubator** | AKI v0, `DeterministicAkiDecisionFabric` (`packages/intelligence-governance/src/aki.ts`): deterministic schema, capability-registration, permission, policy, risk and evidence checks with stable reason codes. GAI-02 evidence can include the live capability descriptor plus its SHA-256 (`action-boundary.ts`). Verdicts and checks persist in `intelligence_aki_decisions` (migration 056). Deterministic knowledge assessment implemented in this change (`packages/intelligence-governance/src/knowledge.ts`, migration 176, knowledge routes flag-gated off by default): provenance, corroboration, structured contradictions within one scope, abstention as `insufficient`, confidence `null`. | Deliberation, verifier ensembles, source-quality scoring, benchmarking, calibrated confidence or full epistemic governance. `conflicts` is always empty today; `allow_with_conditions` is in the contract but never emitted by v0. |
| **AGI Governor** | `GovernorV0` (`packages/intelligence-governance/src/governor.ts`) maps an exact AKI decision and risk to `autonomous`, `human_required` or `blocked`; AKI deny and financial risk block, abstain requires a human. Decisions persist in `intelligence_governor_decisions`. Implemented in this change, not deployed by it (migration 178): deterministic T0–T4 tiers (policy `tiers-v1`) that only narrow — sensitive and wide-scope reads require approval, uncertainty escalates, T4 is blocked by default — with the tier persisted on decisions; persistent objectives missions cite (attribution only) and revocable narrowing-only autonomy grants checked at authorisation and again at Command revalidation (`MODULA_INTELLIGENCE_GOVERNANCE_ENABLED` default off for routes and citations). | A T4 authority holder or amendment process, earned autonomy, scheduled or autonomously pursued objectives, controlled evolution, identity continuity, lifecycle/deployment governance, or achieved human-level AGI. `supervised` is in the contract but never produced. Today's catalogue declares no sensitivity, so the sensitive path is fixture-proven, not claimed for production modules. |
| **MAR / Command Layer / Runtime** | `MissionRuntime` kernel with state-machine enforcement, budgets (8 steps, 32 iterations, 30 s) and 24-hour approval expiry (`packages/mar-runtime/src/runtime.ts`); `assertCommandBoundary` revalidation (`packages/intelligence-governance/src/command.ts`); server binding and store (`services/greenfield-api/src/intelligence/`); registered execution of `record.query` and `record.create` only, with idempotency and approval checks. Routes under `/v1/intelligence`. | Unrestricted agents; shell, SQL, filesystem or arbitrary HTTP; model output as authority; a general capability catalogue beyond the two executable families. |
| **Ledger** | `intelligence_ledger_events` (migration 056), append-only by PostgreSQL trigger; missions, decisions, approvals, executions, artefacts and evidence are attributable; secrets-shaped keys redacted. Implemented in this change, not deployed by it (migration 179, `MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED` default off): owner-only tombstones for terminal missions and read redaction at every mission API read path, accountability retained, history never rewritten. | Physical or cryptographic erasure, retention periods or a sweep, backup or legal-hold rules, or a complete evidence/knowledge history for every Modula intelligence surface. The stored rows remain, access-controlled and append-only. Kaizen, for example, keeps its own append-only audit table. |
| **Circuit Memory** | Implemented in this change, not deployed by it: the service over the 056 tables (migration 177, `/v1/intelligence/circuits`, `MODULA_INTELLIGENCE_CIRCUITS_ENABLED` default off). A revision is a retained governed objective template with provenance to missions, claims and the creating person — no inputs, grants, record contents or credentials. Deterministic validation (the planner denied-intent scan, known non-financial non-destructive families, cited claims in scope and validated or canonical), explicit human activation naming the exact revision, quarantine, deprecation, hard deletion leaving content-free audit, and reuse that creates an ordinary draft mission and starts nothing. A successful mission never creates, validates or activates a Circuit. | Automatic capture, Kaizen-proposed Circuits, measured improvement, automatic quarantine on claim challenge, export, or a product interface. Retained is never trusted forever: every reuse re-enters GAIA, AKI, the Governor, approval and Command revalidation. |
| **Kaizen** | Nodus Kaizen server loop (migration 104, `services/greenfield-api/src/intelligence/kaizen/`, `/v1/intelligence/nodus/kaizen/...`): consent-gated friction capture (three switches, all default off), deterministic classification, proposals, user approval, bounded application, own append-only audit. | Autonomous retraining, or autonomous code, policy or prompt changes. Dataset candidates can only be `pending_review`. |
| **Foundry** | Stage 0 (migration 135, `services/greenfield-api/src/intelligence/foundry/`, admin routes): provenance registry, dataset/run/manifest/evaluation/review-pack records, sealed runs, frozen promotion gates. Two thresholds are deliberately unset decisions. | A training factory in operation. The governing rule still forbids training until provenance, review and evaluation gates exist. |
| **Claims Graph** | Implemented in this change, not deployed by it: personal and workspace claims, evidence for and against, relations, the AKI lifecycle with challenge, quarantine, supersession, lazy expiry and hard deletion leaving content-free audit (migration 176, `/v1/intelligence/knowledge/claims`, `MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED` default off). | Platform or public knowledge, deliberation, source scoring, shared evidence, claims wired into action verification, or a product interface. |
| **Nodus** | Separate existing system: shared semantics in `@modula/intelligence-core`; server release routes (`/v1/intelligence/nodus/releases...`), encrypted backup (`/v1/me/nodus/backup`, migration 108), Kaizen and Foundry surfaces. Device-local inference is owned by the native app, outside this repository. | That server code performs on-device inference, or that local intelligence carries server authority. |
| **Moliboo** | Separate existing system: Genesis companion and certificate (migrations 099–100, `docs/moliboo/GENESIS.md`), provider-neutral identity assembly (`services/greenfield-api/src/ai/moliboo-identity.ts`); identity is not tied permanently to any single model. In this change, a deterministic continuity harness (`packages/intelligence-contracts/src/continuity.ts`, `packages/intelligence-governance/src/continuity.ts`): seven dimensions, lexical expectations only, any failure `changed`, missing evidence never a pass, seed cases parameterised by caller-supplied companion facts. | That the full GAIA → AKI → Governor → Circuit Memory → Kaizen capability-learning lifecycle is operational end to end, or that continuity is certified: the harness is not wired to a provider, is not a route, and a passing report covers only the supplied cases. |

Kaizen and Foundry received no code change in this build programme. Kaizen
already has consent, bounded application and its own audit; feeding Kaizen
friction into claims or Circuits needs a new consent surface. Foundry Stage 0
stays Stage 0; thresholds and training are founder decisions. Nothing here
implies progress on either.

## Contracts: current versus proposed

*Current implementation.* `AkiVerdict` in
`packages/intelligence-contracts/src/domain.ts`, mirrored by the migration 056
check constraint:

```text
allow | allow_with_conditions | require_approval | deny | abstain
```

*Proposal.* `PASS | DENY | ABSTAIN | QUARANTINE` is proposed standardisation
only, requiring an explicit migration decision. `quarantined` currently exists
as a Circuit state and a Foundry lifecycle stage, not as an AKI verdict. See
[aki/VERDICT_CONTRACT.md](aki/VERDICT_CONTRACT.md).

## Historical intent and future work

The definitions, responsibilities and questions are historical intent
([PROVENANCE.md](PROVENANCE.md)). Everything in the right-hand column above is
future work until code, routes or migrations prove otherwise — and when they
do, this table changes in the same change that builds them.

## Constitutional material: status

*Proposal / future work, unless the table above proves otherwise.* The
separation of cognitive powers and ten principles in
[INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md) are foundational
specification principles. The knowledge lifecycle and epistemic states are implemented in this change
for personal and workspace claims only, flag-gated off by default; T0–T4
governance tiers are implemented in this change with T4 blocked by default;
Ledger tombstones and read redaction are implemented in this change as
logical redaction only; the MCIA name, a T4 holder, full epistemic
governance, physical or cryptographic erasure and retention rules are
**not implemented**. Moliboo continuity has a deterministic
harness in this change (see the Moliboo row), not provider-wired testing or
certification. Current risk is `ActionRisk`; current AKI verdicts are `allow`, `allow_with_conditions`,
`require_approval`, `deny` and `abstain`. Proposed verdict language and
lifecycle states must not be substituted for the live contract. Institutions
in the constitution are responsibilities, not the current production topology.
