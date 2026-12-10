# Nodus — local intelligence

**Status labels used on this page:** Current implementation · Future work

The detailed shared semantics stay in `docs/architecture/local-intelligence.md`
and `docs/architecture/intelligence-protocol.md`. This page records the
boundary rules the canonical specification depends on.

## Current implementation

### Shared semantics, not a shared runtime

Greenfield defines shared intelligence semantics (`@modula/intelligence-core`
plus the protocol document) and owns governed shared/server missions. The
native app owns Swift local intelligence: local inference, model lifecycle,
device resources, local tool execution and offline behaviour. The Swift
implementation does not import or execute the TypeScript package; both sides
align through documented contracts.

### Privacy invariant P1

Privacy travels with every request (`INTELLIGENCE_PRIVACY_POLICIES` in
`packages/intelligence-core/src/contracts/privacy.ts`):
`local-only | prefer-local | allow-remote`. When policy is `local-only`, an
implementation must not select or invoke a remote provider, silently change
the policy, queue remote execution for later, or upload input or tool
arguments. Failure must be explicit. `local-only` means local-only; there is
no silent network fallback.

### Bounded offline authority

Native may perform explicitly local-only, narrowly scoped operations. It may
not fabricate Greenfield permission, workspace authority, approval, shared
mission state, Governor authorisation or shared Ledger entries. A native
provider does not become GAIA, and Greenfield does not control a Swift model
directly.

### Tools and provenance

Models propose tools; Modula retains authority: schema validation, permission
check, action validation, then execution of registered capabilities only.
Every completed response makes execution provenance visible (request id,
capability, local or remote, provider id). Chain-of-thought is not a required
public field, and prompts and outputs are not auto-persisted in the core layer.

## Future work

Synchronisation and reconciliation between local and governed server
intelligence are separate future work requiring an explicit bridge. Any bridge
must preserve P1, consent defaults, and the rule that local content is data,
never server authority. See
[../security/TRUST_BOUNDARIES.md](../security/TRUST_BOUNDARIES.md).
