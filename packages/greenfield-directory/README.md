# Greenfield Directory — GF-D06-01 (Child A)

The directory runtime service: the control plane that makes the D04
directory real. Persistence for the D04 record set (14 fields), the
Master-signed record-set document, and the tombstone list; the
registration endpoint (replacing D04's out-of-band step); lifecycle
transitions, executed; quarantine; Master key rotation and trust-root
publication; the NODE_IDENTITY rotation ceremony.

D06 is a proof on disposable databases (D03-5 pattern): no production
migration (proof DDL ships in `sql/`, M2 adopts it), no production
peers, no public flags, no secrets or signing keys in the repo. Master
test keys only, generated per proof run — the production Master key
never appears in the repo or in fixtures.

## Scope

- Directory runtime persistence + Master-signed publication (AC1).
- Registration endpoint: signed manifest → 10-step verification →
  proof-of-possession nonce challenge → `pending` / trust `unverified`
  → certify against the §5 checklist → `certified` (AC2).
- Lifecycle transitions, executed: suspend / reinstate / revoke /
  retire / quarantine / lift (AC3, AC7).
- Master key rotation + trust-root publication (AC9).
- NODE_IDENTITY rotation ceremony records (U8).

Out of scope (sibling children / other missions): durable quota store +
measurement (AC8), verification-service choke point + Master-outage
proof (AC10), pull re-affirmation proof (AC4), mTLS equivalence
argument (AC5), envelope v1.1 decision (AC6). The revocation push
channel is NOT built: pull-based 24h bound is the v1.0 answer,
re-affirmed with reasons (U3).

## Decisions implemented (D06-DECISIONS-DRAFT.md, U1–U14)

- **U1** — D06 builds against merged D05 (PR #339, main `44e5e1d8`).
  The package reuses D05's `verifyManifest`, `verifyDirectoryDocument`
  and `resolvePeer` inputs; it does not re-implement them.
- **U2** — `greenfield-directory-document/1.0` formalised AS-IS
  (records, `issued_at`, `expires_at` ≤ 24h, digest, signature).
  Provisional documents ARE 1.0; future versions bump minor for additive
  fields only, major for breaking; readers accept 1.0 indefinitely. A
  record set with a bad Master signature is rejected wholesale.
- **U6 — Quarantine** is a directory STATUS alongside `suspended`
  (a distinct row in the D04 §5 permits table — see
  `docs/node/04-node-directory.md` §5 and §7). Trigger: Master directory
  authority only, manual, reason + actor recorded. No automatic
  quarantine in v1.0. Effects: the quarantined peer's envelopes are
  HELD (a separate hold state in the receiver's inbox — D05
  `federation_inbox_received.status = 'held'`, NOT dead-lettered); its
  discovery records are not accepted; it cannot certify, register a new
  manifest, or have delegations accepted while quarantined. Exit: Master
  lifts with reason + actor; history retained. Lift always returns the
  node to `pending` — reinstatement requires re-certification.
  Distinguished from suspended: suspended = trust paused pending
  re-verification (reinstatement to `certified` without re-registration
  is possible); quarantined = active containment after a trust incident.
- **U7 — Master rotation.** New trust roots are published as a
  Master-signed trust-root document
  (`greenfield-trust-roots/1.0`, lifetime ≤ 7 days); the rollover
  statement (`greenfield-master-rollover/1.0`) is signed by the OLD key
  naming the new key. Overlap/grace 7 days, matching the NODE_IDENTITY
  grace. Old-key records verify inside the window, rejected after; a
  peer that misses a rotation fails closed; recovery is re-fetching the
  trust roots via the operator out-of-band channel (U14).
- **U8 — NODE_IDENTITY rotation.** The rotation record is signed by the
  OLD key (D04 §6) and published BY THE NODE to the directory; the
  directory verifies the old-key signature + proof-of-possession of the
  new key (the new key signs the same canonical bytes), stores the
  ceremony record, and emits the re-key event. Senders learn via
  directory re-fetch only. A manifest re-issue that introduces a new
  NODE_IDENTITY key without a stored rotation record is refused
  (`KEY_ROTATION_UNRECORDED`). Compromise → DECOMMISSION with a NEW
  `node_id`; a rotation never answers a compromise.
- **U11 — Registration abuse.** Proof-of-possession mandatory. Rate
  limit: max 10 submissions per operator identity per hour (PROPOSED
  number, enforced, documented as proposed-not-measured). Short-name
  hold: 7 days, NON-renewable. Pending-record cap: max 1,000 `pending`
  records directory-wide (PROPOSED), oldest lapse first. Anti-enumeration:
  the same response shape for existing/missing names (quarantined and
  missing share the identical 404), no manifest probing via error text.
- **U12** — Authority-changing events = the D04 list (cutover, delegation
  acceptance, fencing); the verification-service choke point is the
  sibling child's work. This package exposes the re-fetch surface it
  enforces against (`getRecordForDiscovery`, `listVerifiableTrustRoots`).
- **U13 — Retirement gate (fallback).** NO account-home ledger exists
  anywhere in the repo (verified by grep), so the gate is: retirement is
  refused unless the node attests zero accounts (signed attestation over
  canonical `{accounts, node_id}` by its ACTIVE NODE_IDENTITY key) AND
  the Master operator confirms via an out-of-band check recorded in the
  retirement record (confirmer, timestamp, note describing the check).
  Accounts remaining require an approved emergency plan (Master-operator-
  signed emergency-plan record, referenced by id). A false empty
  attestation is a protocol violation leading to suspension.
- **U14 — Trust-root bootstrapping.** Out-of-band in v1.0 (operator
  channel). The first roots come from the operator; rotations come via
  the old-key-signed rollover (U7); a peer with no roots trusts nothing
  until the operator hands it the first set.

## Serving rules (reconciliation of D04 and the U6 decision)

D04 says suspension "stops serving its records for new discovery";
the U6 decision says suspended "last-known records still served".
Both hold, at different layers:

- The published record set (new discovery) excludes `suspended` and
  `quarantined` records. It carries `pending`, `certified`, `revoked`
  (peers must learn revocations) and `retired` (last-known record,
  fail-closed answer). Records whose manifest expired are never served.
- Direct fetch (`GET /v1/directory/records/:nodeId`) returns the
  suspended record explicitly (status `suspended`) so a re-checking peer
  gets an answer, not a silent failure. A quarantined record is NOT
  returned at all (404, same shape as missing) — active containment.

## Layout

- `src/types.ts` — record / transition / tombstone / trust-root /
  rollover / rotation / challenge / certification / retirement types;
  `toPublicRecord` (the 14 D04 fields, nothing else).
- `src/errors.ts` — `DirectoryError` (machine-readable reason + HTTP
  status); every rejection names its check.
- `src/store.ts` — `DirectoryStore` interface + `MemoryDirectoryStore`.
- `src/postgres-store.ts` — `PostgresDirectoryStore` over a minimal
  `SqlExecutor` (`createPgExecutor(pool)` for `pg`; the API adapts
  Kysely the same way). No driver import in package TypeScript.
- `src/record-set.ts` — record-set publication + verification,
  trust-root document + rollover build/verify, verifiable-roots rule.
- `src/registration.ts` — submit → challenge → proof → pending,
  certify, lapse (7-day + cap), discovery/direct-fetch reads.
- `src/lifecycle.ts` — suspend / reinstate / revoke / retire /
  quarantine / lift + the retirement gate.
- `src/rotation.ts` — Master rotation + rollover acceptance; NODE_IDENTITY
  rotation verification + application.
- `src/service.ts` — `DirectoryService`, the facade the API routes and
  the tests construct. Holds no keys.
- `src/http.ts` — framework-agnostic endpoint semantics (`{status, body}`,
  status < 400 success, else `{reason, detail}`); the Fastify adapters
  in `services/greenfield-api/src/directory/` wrap these in the API
  envelope.
- `sql/003_greenfield_directory.sql` — proof DDL (12 tables).
- `test/directory-vectors.test.mjs` — pure vectors (node --test).
- `test/directory-postgres.test.mjs` — Postgres proof (skipped without
  `DIRECTORY_TEST_DATABASE_URL`).

## Tables (proof DDL)

| Table | Contents |
|---|---|
| `greenfield_directory_records` | 14 D04 fields + quarantine fields + full signed manifest |
| `greenfield_directory_transitions` | Every transition: timestamp + reason + actor; enumerable |
| `greenfield_directory_tombstones` | Retired node_ids, never reused; last-known record |
| `greenfield_directory_trust_roots` | Master roots, public keys only; active + retired-with-grace |
| `greenfield_directory_trust_root_documents` | Published trust-root documents |
| `greenfield_directory_rollovers` | Rollover statements (old-key-signed) |
| `greenfield_directory_rotations` | NODE_IDENTITY rotation ceremony records |
| `greenfield_directory_challenges` | PoP nonce challenges (10-min TTL, single-use) |
| `greenfield_directory_submissions` | Submission attempts per operator identity (24h retention) |
| `greenfield_directory_certifications` | Certification checklist evidence |
| `greenfield_directory_retirements` | Attestation + emergency-plan ref + operator confirmation |
| `greenfield_directory_documents` | Published Master-signed record-set documents |

No holds table: a quarantined peer's held envelopes live in D05's
`federation_inbox_received` with `status = 'held'` — the hold state
already exists there; this package does not duplicate it.

## Atlas classification (entries NEEDED — not yet added)

The atlas (`tools/decentralisation-atlas/generate.mjs`) enumerates
tables from `services/greenfield-api/migrations` only, and the D03/D05
federation tables were never classified either (they are proof DDL, not
migrations — no `federation_*` rule exists in
`tools/decentralisation-atlas/classifications.mjs`). So this proof DDL
does not trip the atlas `--check` today. When M2 adopts the DDL as a
production migration, the following entries are needed in
`classifications.mjs` (one rule; no new owner value — `registry` already
exists in OWNERS):

```js
{id: "R-directory", prefix: "greenfield_directory_", owner: "registry", privacy: "internal", replication: "non-replicable", notes: "Master authority node directory (D06): node records, lifecycle transitions, tombstones, Master trust roots, rollovers, rotation ceremony records, challenges, submissions, certifications, retirements, published documents. Node-local operator state; the PUBLISHED artefacts (signed record-set document, trust-root document) are what move to peers, never the rows."},
```

Per-table refinement for M2 to consider (not a separate rule — the
rule above covers the prefix; the notes carry the distinction):

- `greenfield_directory_records` — the published record set IS the
  replication channel, but the row itself (with the stored manifest and
  quarantine internals) never moves: `non-replicable` as a row,
  `replicable` as a published document. Owner `registry`,
  privacy `internal` (operator contact is public by design in the
  published document; the row also holds the full manifest).
- `greenfield_directory_transitions`, `..._tombstones`,
  `..._challenges`, `..._submissions`, `..._certifications`,
  `..._retirements` — `internal` / `non-replicable` (operator audit
  state; tombstone node_ids are public knowledge via the retired
  record, but the tombstone row itself never moves).
- `greenfield_directory_trust_roots`,
  `..._trust_root_documents`, `..._rollovers`,
  `..._rotations`, `..._documents` — public-key / signature material
  only, no secrets: `internal` / `metadata-only` (the published
  documents move as verification metadata; the rows never move).
  No table holds private keys or secrets — nothing here is `secret`.

Writer: `greenfield-api` (the directory routes) once wired; until
then the atlas writer evidence will report `system` (no application
write site observed) — the same fallback the D05 proof tables would
hit, and the reason the entries belong with the M2 adoption, not now.

## API routes (services/greenfield-api/src/directory/)

Public: `POST /v1/directory/registrations`,
`POST /v1/directory/registrations/proof`,
`GET /v1/directory/records/:nodeId`,
`GET /v1/directory/records?short_name=`,
`GET /v1/directory/document`, `GET /v1/directory/trust-roots`,
`POST /v1/directory/rotations`.
Master-operator only (admin allowlist, same pattern as the admin push
routes): `POST /v1/directory/nodes/:nodeId/certify|suspend|reinstate|
revoke|retire|quarantine|quarantine/lift`,
`GET /v1/directory/nodes/:nodeId/transitions`,
`POST /v1/directory/document` (accept a pre-signed document),
`POST /v1/directory/trust-roots/rollover`.
Wiring (register the routes + add the workspace dependency) is NOT in
this package — see the PR report.

## Tests

```sh
pnpm --filter @modula/greenfield-directory build
pnpm --filter @modula/greenfield-directory typecheck
pnpm --filter @modula/greenfield-directory test
```

The Postgres proof needs the disposable database (container `d06a-pg`,
127.0.0.1:55577):

```sh
DIRECTORY_TEST_DATABASE_URL=postgres://postgres:d06a-test@127.0.0.1:55577/directory \
  pnpm --filter @modula/greenfield-directory test:postgres
```

Without the variable the Postgres file skips (same pattern as the D05
proof's `describeIfDb`).
