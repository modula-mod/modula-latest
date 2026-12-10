# MAR — Modula Agent Runtime

**Status labels used on this page:** Current implementation · Future work

## Current implementation

MAR is the Modula Agent Runtime: `@modula/mar-runtime`, described in its
`package.json` as the "Modula Agent Runtime kernel. Enforces the governed
mission lifecycle and dispatches structured capability proposals."

- `MissionRuntime` (`packages/mar-runtime/src/runtime.ts`) runs the mission
  cycle over the frozen `IntelligenceMissionStatus` graph. Status changes go
  through `assertMissionTransition`; planning, verification, authorisation and
  tool dispatch are injected dependencies (`MissionRuntimeDependencies`:
  store, planner, decisions, governor, capabilities, tools). No product module
  is built in, and the kernel does not implement Nodus or AKI.
- Capability discovery uses `GaiaAvailableAction`. An empty catalogue leaves a
  mission in `planning` until a caller registers a module; installable modules
  appear only through the catalogue.
- Budgets: 8 plan steps, 32 iterations, 30 seconds
  (`DEFAULT_MISSION_RUNTIME_BUDGET`). Approvals expire after 24 hours
  (`APPROVAL_EXPIRY_MS`), enforced on the live approve/reject path.
- Unregistered capabilities either block at planning or, in `verify` mode, are
  recorded and routed through AKI and the Governor so they record a fail-closed
  decision — and are still blocked after authorisation, whatever those
  decisions say, so they can never be approved or dispatched.
- Supporting pieces: verified-principal and mission-request parsing
  (`identity.ts`), proposal assessment (`proposal.ts`), redaction
  (`redact.ts`), store interface and in-memory store (`store.ts`,
  `memory-store.ts`), transition commit (`transition.ts`).

The persistent server binding is
`services/greenfield-api/src/intelligence/mission-runtime-binding.ts` with
`mission-runtime-store.ts`, `repository.ts`, `service.ts`, `mission-cancel.ts`
and routes under `/v1/intelligence`. Cancel delegates to
`MissionRuntime.cancel()` for the owning account; already-cancelled is
idempotent success, other terminal states return `INVALID_MISSION_STATE`.

## Future work

A wider registered capability catalogue, cross-step data flow, and any
long-running or scheduled missions. Each must keep the kernel's properties:
injected governance, state-machine enforcement, budgets, fail-closed
unregistered capabilities, and no product module built into the runtime.
