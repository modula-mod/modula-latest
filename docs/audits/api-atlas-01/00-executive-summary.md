# GREENFIELD API ATLAS

Production SHA: `f05d03c237c62d1b0946a760610d1155f02a8520`
Production migration: `073_backup_sequence_acl_defaults`
API service: `modula-production-greenfield-api-1` (healthy)
Worker service: `modula-production-greenfield-worker-1` (DB heartbeat fresh; no Docker healthcheck)
Database: PostgreSQL 16.9
Public API base: `https://api.modula.digital`
<<<<<<< HEAD
HTTP routes discovered: 1312 application / 1844 runtime method routes
Route evidence: local-candidate-runtime for feature branch feat/verification-review-api-1215; not deployed
Public routes: 174
Authenticated routes: 948
Admin/internal routes: 190
Mutating routes: 781
Read-only routes: 531
Routes with request schemas: 429
Routes with response schemas: 0
Routes with automated tests: 1223
=======
HTTP routes discovered: 1467 application / 2073 runtime method routes
Route evidence: local-candidate-runtime for feature branch server/admin-verification-1225; not deployed
Public routes: 190
Authenticated routes: 1056
Admin/internal routes: 221
Mutating routes: 862
Read-only routes: 605
Routes with request schemas: 509
Routes with response schemas: 0
Routes with automated tests: 1355
>>>>>>> origin/main
Routes live-probed: 26 unique routes
Routes with known callers: 561
Database tables: 616
Workers: 1 GreenField worker
Queues: PostgreSQL outbox plus background job tables
Scheduled jobs: 0 module schedules; worker poll/reap loops are process timers
Webhooks: 1 module-backend ingress family; 0 provider webhook families and 0 production module webhook deliveries
Complete capabilities: 34
Partial capabilities: 10
Missing capabilities: 5
P0 gaps: 0
P1 gaps: 15
P2 gaps: 20
P3 gaps: 4

Status: **PASS**. The map is complete: 35 bounded anonymous probes, 95 authenticated production checks, and 28 controlled ownership/trust checks passed. Known defects remain registered and regression-tested.

## Domain summary

| Domain | Routes | Complete capabilities | Partial capabilities | Missing/client-only | P0 gaps |
| --- | --- | --- | --- | --- | --- |
| Auth | 66 | 5 | 0 | 1 | 0 |
| Account | 18 | 4 | 1 | 0 | 0 |
| Profile | 13 | 4 | 1 | 1 | 0 |
| Social | 20 | 0 | 0 | 0 | 0 |
| Feed | 30 | 2 | 1 | 0 | 0 |
| Posts | 25 | 11 | 0 | 2 | 0 |
| Comments | 18 | 0 | 0 | 0 | 0 |
| Reactions | 16 | 0 | 0 | 0 | 0 |
| Media | 35 | 0 | 0 | 0 | 0 |
| Search | 11 | 4 | 0 | 0 | 0 |
| Discover | 2 | 1 | 4 | 0 | 0 |
| Activity | 8 | 1 | 1 | 1 | 0 |
| Modules | 170 | 2 | 2 | 0 | 0 |
| Module Runtime | 29 | 0 | 0 | 0 | 0 |
| Intelligence | 99 | 0 | 0 | 0 | 0 |
| Moderation | 3 | 0 | 0 | 0 | 0 |
| Operations | 6 | 0 | 0 | 0 | 0 |

## Candidate and production conclusions

- The running API and worker are the same OCI revision, `f05d03c237c62d1b0946a760610d1155f02a8520`; that revision exactly matches captured `origin/main`.
<<<<<<< HEAD
- Candidate source/runtime reconciliation is exact: 1844 = 1312 application routes + 532 automatic framework routes; there are no unexplained source-only or runtime-only application routes. Production remains separately observed at 630 runtime method routes on f05d03c237c62d1b0946a760610d1155f02a8520.
=======
- Candidate source/runtime reconciliation is exact: 2073 = 1467 application routes + 606 automatic framework routes; there are no unexplained source-only or runtime-only application routes. Production remains separately observed at 630 runtime method routes on f05d03c237c62d1b0946a760610d1155f02a8520.
>>>>>>> origin/main
- API-FIX-01 ownership, permission, private-follow, reaction and signed-release trust controls are deployed; isolated cryptographic-negative production fixtures remain pending. Historical unsigned releases remain untrusted. Remaining risks include missing module artifacts/assets, non-operational AI/GAIA/Nodus paths, client-only link/poll composition, and media edge/durability gaps.
- No P0 was established by static, authenticated production, or controlled exact-schema acceptance. Known P1/P2 failures remain explicit.

## What GreenField Is Missing

### Missing for Modula Native

- A profile modules surface, Native adoption of the now-live follow-request lifecycle, dedicated request/mention activity contracts, and real link/poll persistence. Evidence: capability matrix and gap register.

### Missing for Social

- Native adoption of the live private-follow approval contract, stable pagination for Discover/activity, and a documented real-time/polling contract. Reaction notification replay is complete; broader activity reliability remains future work.

### Missing for Profiles

- Profile-link CRUD and one canonical owned-media path; raw public avatar/cover URLs remain a competing model.

### Missing for Posts/Media

- Explicit link/poll contracts, aligned public upload limits, controlled activation of the candidate orphan/expired-file cleanup worker, and host-loss recovery/object replication.

### Missing for Product Hub

- Complete immutable package/artwork bytes, production artwork, and automated signed ingestion.

### Missing for Modules

- Complete historical artifact/descriptors, explicit review of two pre-existing unreviewed installations, and removal of Vault-specific branches. Production signatures and fail-closed recorded grants are enforced.

### Missing for Third-Party Module Developers

- Enabled community/remote execution, working source synchronization, signed release ceremony and a fully generic governed action/function path.

### Missing for GAIA/AKI/AGI

- An operational planner/provider and production mission acceptance. AKI/Governor/command enforcement exists but production state is empty.

### Missing for Nodus Integration

- A local/offline Nodus handshake, capability discovery, proposal/approval and ledger synchronization contract.

### Missing for Security

- Remediation of the reproduced legacy function and AI-stream ownership failures, schema-declared boundaries, signature-required trust and uniform private-resource not-found semantics.

### Missing for Production Operations

- Worker container health, storage readiness/recovery, end-to-end correlation/metrics, and resolved dead letters.

### Missing for Developer Experience

- Canonical OpenAPI schemas, deterministic typed clients, explicit route deprecations and runtime SQL-to-route tracing in a disposable harness.

Every item above is expanded with evidence, impact, dependency and verification in `11-gap-register.md` and `12-remediation-roadmap.md`.

## Existing GreenField Capabilities Not Currently Used

- Complete passkey/TOTP/recovery/session security APIs, developer/build coordination, module installation descriptors, generic verified MPS ModuleHost execution, and governed intelligence mission routes exist beyond current observed client usage.
<<<<<<< HEAD
- 1038 registered routes have no statically observed product-client caller; 958 are test-observed without a product-client caller. Per-route evidence is in `api-atlas.json`.
=======
- 1186 registered routes have no statically observed product-client caller; 1083 are test-observed without a product-client caller. Per-route evidence is in `api-atlas.json`.
>>>>>>> origin/main
- Real AI provider adapters exist, but all real providers are unconfigured; only a development mock is available and excluded by the production resolver.

## Duplicate or Competing Implementations

- Legacy base64 post media versus canonical two-stage attachments.
- Legacy sessions/likes versus account sessions/typed reactions.
- Raw profile avatar/cover URLs versus owned attachment bindings.
- Generic ModuleHost execution versus Vault-specific core branches in intelligence, AI, search and Board presentation.

The preferred paths are canonical attachments, account security/session contracts, typed reactions, owned profile-media bindings and manifest-driven generic hosting.

## Surface Exists, Backend Does Not

- Link and poll composer UI/types do not have persistence contracts.
- Connector metadata advertises webhook support without provider ingress routes.
- Module presentation rows may advertise assets without bytes; most releases lack artifact bytes.
- GAIA/provider interfaces exist, but no real provider is operational and GAIA recognizes only fixture objectives.
- Module GitHub synchronization code and routes exist, but production has no source and automation is disabled.
