# GAIA — runtime

**Status labels used on this page:** Current implementation · Future work

"Runtime" here means how GAIA runs inside the governed mission cycle. GAIA is
not the executing runtime; that is MAR ([../runtime/MAR.md](../runtime/MAR.md)).

## Current implementation

### The interface

`GaiaPlanner` (`packages/intelligence-contracts/src/domain.ts`) is
provider-neutral: `plan(input: GaiaPlanningInput): Promise<GaiaPlan>`. The
input is the mission plus the advertised `GaiaAvailableAction[]` catalogue.
The planner sees descriptors, not record contents, and can select only what
was advertised.

### GAI-01: deterministic fixtures

`DeterministicTestPlanner` (`packages/intelligence-governance/src/gaia.ts`)
exists for CI and reproducible acceptance. It supports explicit fixtures: a
recent-Vault-Notes query, an isolated approval-fixture note creation, and
unknown-capability and financial fixtures used to prove blocking. No paid
model API, orchestration framework or model provider is required.

### GAI-02: deterministic dynamic planner

`DynamicPlanner` (planner label `dynamic-deterministic-v0`) wraps the GAI-01
planner without changing it — the four fixture objectives still delegate
byte-identical — and plans everything else deterministically from the
objective plus the advertised catalogue:

- **Denied intents first.** Financial language, shell/SQL/command language and
  delete-everything language are recognised before binding and produce a
  single denied proposal. A denied phrase anywhere fails the whole mission
  closed.
- **Clause splitting, at most 8 steps** (`MAX_DYNAMIC_PLAN_STEPS`). One
  unbindable clause makes the whole plan a single denied/unavailable step;
  the mission blocks with zero executions.
- **Query binding** requires a real query signal, so an unrelated objective
  never silently becomes a records query. Limits are clamped to the action's
  declared bounds; sorting is only ever `createdAt`/`updatedAt`.
- **Create binding** takes field values only from quoted strings and only for
  fields the collection declares (`GaiaAvailableAction.fields`). A required
  string field with no supplied value makes the clause unplannable: the
  planner invents no content.

The full binding rules stay in `docs/architecture/intelligence.md`. The
server-side catalogue projection is `projectAiCallableAvailableActions` in
`services/greenfield-api/src/intelligence/action-boundary.ts`; the only
executable families today are `record.query` and `record.create`.

### The plan-validation boundary

Every planner's output passes `validateGaiaPlan`
(`packages/intelligence-governance/src/plan-validation.ts`) in MAR's
planning phase, before anything is persisted. A valid plan names the
mission, carries 1–8 pending steps in order with dependencies only on
earlier steps, and either matches the advertised catalogue exactly on
every step — family, capability, module, action and collection, declared
fields only, declared limits only, the two timestamp sorts only — or is
the single named declined step (`module.absent`,
`capability.unavailable`, `financial.fixture`, `shell.command`,
`record.delete`, plus the GAI-01 `unknown.superpower` fixture), with no
module, action or input. There is no blanket bypass: a sentinel mixed
with an executable step, repeated, or carrying input is invalid, host
capabilities are refused even when a catalogue lists them, and an
advertised family with no input schema fails closed. An invalid plan
blocks the mission with the validation reason codes in the Ledger and
zero executions, so a later step can no longer be discovered invalid
after an earlier one has already run. Passing grants nothing: AKI,
the Governor, approval and Command revalidation all still apply to
every step. Deterministic declined steps carry explicit reason codes
in their descriptions.

### The structured model-proposal parser — not wired

`ModelGaiaPlanner` (`packages/intelligence-governance/src/model-planner.ts`)
is a strict parser behind `GaiaPlanner`, taking an injected
`StructuredCompletionPort` function. It holds no provider, credentials
or network code, and it is **not wired** into the server: the governed
planner remains the deterministic one, and
`services/greenfield-api/src/intelligence/provider-selection.ts` keeps
saying so, because it is true. The port would see only the objective,
the advertised descriptors and a static closed schema — never record
contents or identifiers. The denied-intent scan runs before the port is
called; unknown fields (including any reasoning field — chain-of-thought
is neither requested nor stored), malformed JSON, unadvertised
capabilities and invented content all decline as one
`capability.unavailable` step. Ids, orders, dependencies and
descriptions are written by code, create strings must be strings the
objective itself quotes, and the finished plan must pass the same
validation boundary MAR enforces.

### Budgets

MAR bounds the cycle GAIA plans inside: 8 plan steps, 32 iterations, 30
seconds (`DEFAULT_MISSION_RUNTIME_BUDGET` in
`packages/mar-runtime/src/runtime.ts`). Steps run strictly in order and cannot
consume a previous step's output.

## Future work

Cross-step data flow, a wider registered capability catalogue, and wiring
a model-backed planner are future work. Model-backed planning remains
**not wired**: wiring needs a founder decision on provider, credentials,
consent and quota for the governed path, privacy-policy travel
(`local-only` must never escalate), and continuity evaluation. Cross-step
data flow needs typed bounded references resolved before verification, so
approvals always show the exact command. Each family in a wider catalogue
needs schema, permissions, risk inputs, reversibility, idempotency and
evidence first. Each must preserve: advertised capabilities only, denied
intents failing closed, no invented content, and proposal-only output.
