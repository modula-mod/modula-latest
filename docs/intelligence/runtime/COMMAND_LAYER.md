# Command Layer

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

The Command Layer is the structured invocation of intelligence capabilities:
the common bridge between interface, intelligence and modules. In the current
boundary it has one precise job — ask, immediately before execution, whether
this exact command is still valid now.

## Current implementation

`assertCommandBoundary` (`packages/intelligence-governance/src/command.ts`)
revalidates, and throws typed `IntelligenceError`s rather than returning
advice:

- authorisation identity matches the proposal and mission;
- the Governor did not block execution;
- the authorisation allows the proposal's exact capability;
- permission is still granted and workspace access is still valid;
- the current schema still accepts the proposal;
- for `human_required` or `supervised`, a current approved approval exists
  for this proposal and has not expired (read on the runtime's own clock);
- the proposal has not already been executed.

Earlier checks are never a substitute. The server boundary
(`services/greenfield-api/src/intelligence/action-boundary.ts`) resolves the
proposal against the live catalogue, returns the descriptor and its SHA-256 as
AKI evidence, and executes only `record.query` and `record.create` through
`GreenfieldModuleRecordService`, which independently rechecks installation,
collection declaration, account ownership and permission.

Idempotency and concurrency: mutations require a proposal idempotency key;
`intelligence_runs.proposal_id` and the mission/proposal/key tuple are unique;
row locks and conditional transitions prevent two workers or two approval
resolvers claiming the same side effect (migration 056,
`docs/architecture/intelligence.md`).

The Command Layer exposes no shell, JavaScript evaluation, raw SQL,
filesystem, SSH, Docker, arbitrary HTTP or unrestricted provider tool.

## Future work

More registered capabilities behind the same boundary, and a universal command
surface across interface and intelligence. The revalidation list may grow; it
may not shrink for convenience, and no caller — human interface, GAIA, Moliboo
or module — gets a private path around it.
