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

### Budgets

MAR bounds the cycle GAIA plans inside: 8 plan steps, 32 iterations, 30
seconds (`DEFAULT_MISSION_RUNTIME_BUDGET` in
`packages/mar-runtime/src/runtime.ts`). Steps run strictly in order and cannot
consume a previous step's output.

## Future work

Cross-step data flow, a wider registered capability catalogue, and any
model-backed planner are future work. Each must preserve: advertised
capabilities only, denied intents failing closed, no invented content, and
proposal-only output.
