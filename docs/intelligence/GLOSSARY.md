# Glossary

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

Each term is defined once, here. Subsystem pages explain behaviour and status;
they do not redefine terms. Product language uses **identity**, not "profile",
for a person or identity.

## Systems

- **GAIA** — *Historical intent.* The operational intelligence: understanding,
  reasoning, planning, generation, context and agent intelligence. No
  founder-confirmed expansion of the name GAIA is known; none may be invented.
  GAIA proposes; it does not directly execute. See [gaia/DEFINITION.md](gaia/DEFINITION.md).
- **AKI — Artificial Knowledge Incubator** — *Historical intent, explicitly
  established 9 February 2026.* A cognitive institution for verification,
  validation, deliberation, knowledge incubation and epistemic governance. AKI
  determines what Modula should trust. Not a chatbot, personality, single
  model, conventional database, autonomous execution engine, or
  unquestionable absolute truth. See [aki/DEFINITION.md](aki/DEFINITION.md).
- **AGI Governor** — *Historical intent.* The governance and orchestration
  responsibility: objectives, autonomy, authorisation, policy, human
  oversight, auditability, knowledge promotion, identity continuity and
  controlled evolution. Modula's AGI does not claim achieved human-level AGI.
  See [agi/DEFINITION.md](agi/DEFINITION.md).
- **MAR — Modula Agent Runtime** — *Current implementation.* The mission
  runtime kernel (`@modula/mar-runtime`) that runs the governed mission
  lifecycle and dispatches structured capability proposals. See
  [runtime/MAR.md](runtime/MAR.md).
- **Command Layer** — *Current implementation.* The revalidating boundary
  immediately before execution: is this exact command still valid now? See
  [runtime/COMMAND_LAYER.md](runtime/COMMAND_LAYER.md).
- **Modula Runtime** — *Current implementation.* The registered runtime that
  performs an authorised capability (today, the existing Greenfield module
  record runtime for the governed path).
- **Ledger** — *Current implementation.* The append-only, attributable record
  of governed missions, decisions, approvals, executions and artefacts. See
  [runtime/LEDGER.md](runtime/LEDGER.md).
- **Circuit Memory** — *Historical intent; schema and contracts only today.*
  Persistent, structured and reusable cognitive memory. See
  [circuit-memory/DEFINITION.md](circuit-memory/DEFINITION.md).
- **Circuit** — *Current implementation (contract).* A versioned, scoped
  card/revision pair (`CircuitCard`, `CircuitRevision`) with state `draft`,
  `validating`, `active`, `deprecated` or `quarantined`.
- **Kaizen** — *Historical intent; consent-gated Nodus loop today.* Continuous,
  measurable and controlled improvement. See [kaizen/DEFINITION.md](kaizen/DEFINITION.md).
- **Nodus** — *Current implementation (separate system); organisational
  Nodus is future work.* Personal and local intelligence infrastructure
  today, including on-device inference owned by the native app and
  server-side release, backup, Kaizen and Foundry surfaces. Organisational
  Nodus is future work, not a current implementation. See
  [nodus/DEFINITION.md](nodus/DEFINITION.md).
- **Moliboo** — *Current implementation (separate system).* A person's
  personal AI agent, identity and user-facing companion; its identity is not
  tied permanently to any single model. See [moliboo/DEFINITION.md](moliboo/DEFINITION.md).
- **Foundry** — *Current implementation, Stage 0 only.* Provenance registry,
  review packs and promotion gates for model development. Not a training
  factory in operation. See [foundry/FOUNDRY.md](foundry/FOUNDRY.md).
- **Claims Graph** — *Future work.* Intended evidence-backed knowledge
  relationships. No working server service was found. See
  [claims-graph/CLAIMS_GRAPH.md](claims-graph/CLAIMS_GRAPH.md).
- **GreenField / Forge** — Backend infrastructure and the contribution
  pipeline supporting platform capabilities. They are infrastructure, not
  intelligence responsibilities, and are specified elsewhere.

## Governed-mission terms

- **Mission** — *Current implementation.* One governed objective with a
  lifecycle enforced in code and PostgreSQL (`IntelligenceMissionStatus`).
- **Objective** — What was asked. Content, never authority.
- **Plan / step** — *Current implementation.* GAIA's structured proposal
  (`GaiaPlan`, `GaiaPlanStep`), at most 8 steps in the deterministic planner.
- **Proposal (action proposal)** — *Current implementation.* One structured
  `ModulaActionProposal` naming a family, capability and input. A proposal is
  data until verified, authorised and revalidated.
- **Capability** — A registered, advertised action. Only registered
  capabilities can be authorised or executed; content cannot create one.
- **Evidence** — *Current implementation.* References and metadata
  (`EvidenceReference`), never fabricated support and never model
  chain-of-thought. See [aki/EVIDENCE.md](aki/EVIDENCE.md).
- **Verdict** — *Current implementation.* AKI's `AkiVerdict`:
  `allow | allow_with_conditions | require_approval | deny | abstain`.
  `PASS | DENY | ABSTAIN | QUARANTINE` is a *proposal* only. See
  [aki/VERDICT_CONTRACT.md](aki/VERDICT_CONTRACT.md).
- **Authorisation** — *Current implementation.* The Governor's bounded
  decision for one exact proposal (`GovernorAuthorization` in code:
  `autonomous | supervised | human_required | blocked`).
- **Approval** — *Current implementation.* An explicit, owner-bound, expiring
  human decision on one proposal. Approval is not a standing permission.
- **Risk** — *Current implementation.* `ActionRisk`: `read_only`,
  `write_reversible`, `write_irreversible`, `external_side_effect`,
  `privileged`, `financial`, `unknown`. Unknown is never safe.
- **Quarantine** — *Historical intent and proposal.* Isolating unreliable or
  unverified knowledge or capabilities pending investigation. Today
  `quarantined` exists as a Circuit state and a Foundry lifecycle stage, not
  as an AKI verdict.
- **Knowledge incubation** — *Historical intent / future work.* Developing raw
  information into structured, trusted knowledge under AKI. See
  [aki/KNOWLEDGE_INCUBATION.md](aki/KNOWLEDGE_INCUBATION.md).
- **Epistemic governance** — *Historical intent / future work.* Determining
  what qualifies as trusted knowledge, and under what evidence.
- **Promotion** — Authorising verified knowledge, a Circuit or a model
  candidate to become canonical or active. Promotion is always a governed
  decision, never a side effect of success.
- **Identity** — The product noun for a person or identity in Modula. New
  documentation does not use "profile" for this.

## The fundamental questions

*Historical intent.* A mnemonic, not a boundary definition:

- GAIA: What can we do?
- AKI: What can we trust?
- AGI: What should we do, and are we authorised?
- Circuit Memory: What should we retain?
- Kaizen: How can we improve?
- Nodus: What knowledge is available?
- Moliboo: How can I serve my user?

## Constitutional terms

- **Separation of cognitive powers** — *Proposal / foundational intent.* Each
  institution has jurisdiction, power and limitation; none holds unrestricted
  cognitive, legislative, executive and historical power. See
  [INTELLIGENCE_CONSTITUTION.md](INTELLIGENCE_CONSTITUTION.md).
- **Epistemic status** — *Proposal.* Where knowledge stands in the proposed
  lifecycle (Observed to Expired), always with kind and scope. Not an AKI
  verdict.
- **Canonical (knowledge)** — *Proposal.* Accepted into trusted knowledge
  within a defined scope, and still challengeable.
- **Governance tier (T0–T4)** — *Proposal.* Risk-based governance scaling, not
  verb-based classification. Not in code today.
- **Delegated authority** — *Proposal.* Explicit, revocable authority a user
  grants intelligence, with explicit and auditable constraints.
- **MCIA** — *Proposal.* "Modula Constitutional Intelligence Architecture", a
  proposed name and open decision, not an adopted product name.
