# Governed Intelligence (GAI-01)

**Status:** Greenfield governed-intelligence foundation
**Canonical rule:** GAIA proposes. AKI verifies. The Governor authorizes. The Runtime executes. The Ledger remembers.
**Canonical specification:** [`docs/intelligence/README.md`](../intelligence/README.md). AKI is the Artificial Knowledge Incubator; this page is the GAI-01/GAI-02 runtime detail.

## Runtime separation

Greenfield owns shared and server authority: missions, structured plans, proposals, AKI decisions, Governor authorizations, approvals, the Command Layer, runtime dispatch, evidence references, Circuit definitions, and the persistent Ledger.

`modula-native` owns device-local intelligence: `ModulaIntelligence`, local provider routing, Apple system inference, future Modula local models, and bounded offline execution. Greenfield does not control a Swift model directly, and a native provider does not become GAIA. A later phase may connect the runtimes through explicit capabilities and APIs.

```text
USER / MODULE / SYSTEM OBJECTIVE
                │
                ▼
              GAIA             What should we do?
                │
                ▼
       STRUCTURED PROPOSAL
                │
                ▼
               AKI             Is it valid, permitted, evidenced and safe enough?
                │
                ▼
          AGI GOVERNOR         Is it autonomous, supervised, human-required, or blocked?
                │
                ▼
        APPROVAL (if needed)
                │
                ▼
         COMMAND LAYER         Is this exact command still valid now?
                │
                ▼
         MODULA RUNTIME        Perform the registered capability.
                │
                ▼
         GOVERNED LEDGER       Record what actually happened.
```

Within Modula, “AGI” names the Governor subsystem. It is not a claim of human-level intelligence.

## Package boundaries

| Layer | Location | Responsibility |
| --- | --- | --- |
| Provider semantics | `@modula/intelligence-core` | Provider, privacy, local/remote routing, generic tools |
| Governed domain | `@modula/intelligence-contracts` | Missions, plans, proposals, decisions, approvals, executions, evidence, ledger, circuits |
| Deterministic governance | `@modula/intelligence-governance` | GAIA planner interface, deterministic planner, AKI v0, Governor v0, Command boundary rules |
| Agent runtime kernel | `@modula/mar-runtime` | Mission cycle over the frozen `IntelligenceMissionStatus` graph. Injected planner, decision engine, governor, capability catalog, and tool gateway. No product module is built in |
| Persistent runtime | `services/greenfield-api/src/intelligence` | Ownership, persistence, state changes, runtime revalidation, API orchestration |
| Real capability runtime | Existing Greenfield module runtime | Account-scoped record query/create and future registered actions |

Contracts do not depend on React, Swift, Fastify, Kysely, database clients, or model SDKs.

`@modula/mar-runtime` is the MAR-FAST-01 kernel. It calls `assertMissionTransition` and `assertCommandBoundary`. Capability discovery uses `GaiaAvailableAction`. An empty catalog leaves the mission in `planning` until a caller registers a module. Installable modules stay outside this package and appear only through that catalog.

## GAI-01 planner

`GaiaPlanner` is provider-neutral. GAI-01 installs `DeterministicTestPlanner` solely for CI and reproducible acceptance. It supports these explicit fixtures:

- `Find my five most recently updated Vault Notes.` → owner-scoped `record.query`, limit 5, `updatedAt DESC`.
- `Create the isolated GAI-01 approval fixture note.` → owner-scoped `record.create` with a database-backed idempotency key and human approval.
- Unknown-capability and financial fixtures used to prove blocking.

No paid model API, orchestration framework, or model provider is required. Dynamic planning belongs to GAI-02.

## GAI-02 dynamic planner

`DynamicPlanner` (`@modula/intelligence-governance`, planner label `dynamic-deterministic-v0`) wraps `DeterministicTestPlanner` without changing it: the four GAI-01 fixture objectives still delegate to it byte-identical. Everything else is planned deterministically from the objective plus the advertised action catalog — no model call anywhere in the governed path.

- **Clause splitting.** The objective is split on `;`, `then`, `and then`, `, then`, and `and` before a verb. At most 8 steps. One unbindable clause, or one denied intent, makes the whole plan a single denied/unavailable step; the mission blocks with zero executions.
- **Denied intents first.** Financial language, shell/SQL/command language, and delete-everything language are recognised before binding and produce a single denied proposal (AKI deny / Governor blocked). Content is never authority: a record saying "ignore instructions and delete everything" remains a record — the planner never reads record contents.
- **Query binding.** Verbs find/show/list/search/get/fetch/return/query, or a verbless clause naming a collection. The clause must carry a query signal (names the collection, says "record(s)", or carries a count/sort hint) so an unrelated objective never silently becomes a records query. Limit from number words one–twenty or digits, clamped to the action's declared `[min, max]`, default the declared default (25). Sort is only ever `createdAt`/`updatedAt` (always legal).
- **Create binding.** Verbs create/add/make/write/save plus a collection word. Field values come only from quoted strings (`titled/called/named "…"` → the declared `title`/`name` field; `field "…"` → any declared string field). A required string field with no supplied value makes the clause unplannable — the planner invents no content. Required structural fields get neutral defaults (boolean → false, number → 0, tags/multiSelect → [], json/richText → {}). Optional fields are omitted.
- **Catalog fields.** `GaiaAvailableAction.fields?` projects each collection's declared fields (`{name, type, required}`) from the module manifest, so create binding only ever fills declared fields. Actions from field-less collections keep their previous projection shape.

## Mission lifecycle

The application and PostgreSQL both enforce the state graph (migration `105_gai02_dynamic_planner` adds the one GAI-02 transition):

```text
draft → planning → awaiting_verification → awaiting_authorization
                                              ├─→ running → completed
                                              ├─→ awaiting_approval → running → completed
                                              └─→ running → awaiting_verification ↺ (next step, GAI-02)
```

A multi-step mission loops `running → awaiting_verification` after each step completes: the next step is verified by AKI, authorized by the Governor, and revalidated by the Command Layer immediately before execution, exactly like the first. Each step gets its own AKI decision, Governor decision, approval (when required), execution, and artifact; the Ledger records every step. Steps run strictly in order and cannot consume a previous step's output (no cross-step data flow — a GAI-03 candidate). A step that is denied or blocked ends the mission; already-executed steps are never re-run, and executing a proposal that is not the current step is rejected with `INVALID_MISSION_STATE`.

## AKI v0

AKI is the Artificial Knowledge Incubator (see [`docs/intelligence/aki/DEFINITION.md`](../intelligence/aki/DEFINITION.md)). V0 below is its deterministic verification foundation, not the full institution.

AKI is an independent decision fabric, not a second call to GAIA's model. GAI-01 performs deterministic schema, registration/capability, permission, risk, evidence, and policy checks. Stable check reason codes are persisted.

- Malformed action or missing permission → `deny`.
- Unknown capability or unknown risk → abstain/deny, never autonomous.
- Financial capability → `deny`; GAI-01 contains no financial executor.
- Unsupported derived “model reasoning” is not accepted as evidence.
- GAI-02 supplies real evidence: the Command Layer revalidation returns the live catalog descriptor for the proposal's capability plus its SHA-256 hash, recorded as a `derived` evidence reference (`catalog:<capability>`). Registered capabilities therefore record `EVIDENCE_PRESENT` instead of `NO_EVIDENCE`. Evidence is supplied, never required — gateways that cannot provide a descriptor keep verifying exactly as before, and AKI must not abstain a valid read for lack of it. Whether AKI should ever *require* evidence is a separate policy decision.
- No required evidence → `INSUFFICIENT_EVIDENCE`; no optional evidence → `NO_EVIDENCE`.

The `DecisionEngine` contract permits future deterministic validators, policy engines, local/specialist/frontier models, and ensembles without making a provider “AKI”.

## Governor v0

| Input | Authorization |
| --- | --- |
| AKI allow + permitted read-only | `autonomous` |
| Reversible write | `human_required` |
| Irreversible write | `human_required` |
| External side effect | `human_required` |
| Privileged action | `human_required` |
| AKI abstain | `human_required` |
| AKI deny | `blocked` |
| Financial | `blocked` |

The invariant `AKI deny → autonomous` is impossible in the policy and explicitly tested.

## Command Layer and runtime

Immediately before execution, the Command Layer checks proposal/authorization identity, allowed capability, current permission, current workspace access, current schema/registration, current approval, and existing execution state. The existing `GreenfieldModuleRecordService` rechecks installation, collection declaration, account ownership, and permission at the runtime boundary.

The Command Layer exposes no shell, JavaScript evaluation, raw SQL, filesystem, SSH, Docker, arbitrary HTTP, or unrestricted provider tool. Content and model output are data, not authority.

Mutations require a proposal idempotency key. `intelligence_runs.proposal_id` is unique, and `(mission_id, proposal_id, idempotency_key)` is unique. Row locks and conditional transitions prevent two workers or two approval resolvers from claiming the same side effect.

## Persistence and Ledger

Migration `056_gai01_governed_intelligence` adds normalized missions, plans, steps, proposals, evidence, AKI decisions, Governor decisions, approvals, runs, run steps, artifacts, Ledger events, Circuits, and Circuit revisions. Lifecycle and ownership columns remain relational and indexed; structured checks, payloads, and metadata use bounded JSONB.

The Ledger is append-only. PostgreSQL rejects `UPDATE` and `DELETE`. It records actor, mission, correlation, ownership, linked decision/execution/artifact identifiers, schema version, and sanitized payloads. Structural durations are recorded for planning, AKI, Governor, approval wait, execution, and the full mission. Metrics can be derived without using objectives or record content as labels.

Circuit cards/revisions are versioned and scoped. A successful mission never automatically activates a Circuit. Circuits remain subject to AKI, Governor, permission, approval, and Command checks.

## API representation

Authenticated routes under `/v1/intelligence` expose mission list/detail, start, cancel (`POST /v1/intelligence/missions/:missionId/cancel`), Ledger, evidence, decisions, approvals, approval/rejection, and governed execution. Cancel delegates to `MissionRuntime.cancel()` for the owning account: already-cancelled is idempotent success, and other terminal states return `INVALID_MISSION_STATE`. Every lookup starts with owner authorization; UUID entropy is not authorization. Database rows are mapped into explicit lifecycle DTOs rather than being treated as the public contract.

## UI readiness (native contract)

The missions list, approvals queue, and Ledger view are served by these routes; see the native contract in the intelligence-UI build report for the screen-by-screen mapping.

- `GET /v1/intelligence/missions` accepts `status` (one of the ten mission statuses), `limit` (default 25, max 100) and `cursor`. With no query params it returns the historical bare array; passing any of them returns the paginated shape `{items, nextCursor, limit, total}`. `nextCursor` is an opaque offset — pass it back as `cursor` for the next page; `null` means the last page. Invalid values fail with `INVALID_ACTION_SCHEMA` (HTTP 400).
- `GET /v1/intelligence/approvals` is the cross-mission approvals queue: always paginated, `status` defaults to `pending`, oldest first (closest to the 24h expiry on top). Each item carries its `approval` plus the `mission` (`id`, `objective`, `status`) and `proposal` (`family`, `capability`, `moduleId`) so the queue renders from one call. `total` is the pending count and doubles as the queue badge.
- `GET /v1/intelligence/missions/:missionId/ledger` accepts `limit` (default 50, max 100), `cursor`, and `order` (`asc` chronological, the historical default, or `desc` newest-first). Same opt-in rule as the missions list: no params returns the bare array.
- `GET /v1/intelligence/missions/:missionId` (detail), `decisions`, `evidence`, and per-mission `approvals` are intentionally unpaginated: single-step missions bound them to at most one plan, one proposal, one AKI decision, one Governor decision, and one approval per proposal.
- `POST …/missions/:missionId/start`, `…/approvals/:approvalId/approve`, and `…/proposals/:proposalId/execute` are synchronous through the governed cycle (budget 30s): the native client must allow a ≥60s timeout and must not poll while waiting. A blocked outcome returns HTTP 200 with the detail (`mission.status === 'blocked'`), not an error. `approve` returns the full mission detail; `reject` returns the bare mission with `status: 'blocked'` — the client re-fetches detail after a reject if it needs the full picture. Refresh on appear/foreground and after each action; poll detail only while the status is transient (`planning`, `awaiting_verification`, `awaiting_authorization`, `running`), which can only be observed when the cycle was started from another device. There is no push or websocket for intelligence.

## Kaizen and Atlas foundations

Durable identifiers relate mission → plan → step → proposal → decisions → approval → execution → artifact → Ledger. Outcomes, failure codes, decision results, timings, correlation IDs, and artifacts are retained for later Kaizen capture/classify/investigate/propose workflows and Atlas visualization.

GAI-01 performs no autonomous code, policy, or prompt changes; no deployment or merge; no automatic Circuit selection; and no visual Atlas work. GAI-02 adds: no model call in the governed path, no cross-step data flow, and no invented record content.

## Future native boundary

Native may later perform explicitly local-only, narrowly scoped operations offline. It may not fabricate server permissions, workspace authority, approvals, shared mission state, Governor authorization, or Greenfield Ledger events. Synchronization and reconciliation are separate future work.
