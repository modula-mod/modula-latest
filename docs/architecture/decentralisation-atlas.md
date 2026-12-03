# Decentralisation Atlas (GF-D00-01)

Machine-readable register: [`decentralisation-atlas.json`](decentralisation-atlas.json).
Generator: [`tools/decentralisation-atlas/generate.mjs`](../../tools/decentralisation-atlas/generate.mjs).
Classifications: [`tools/decentralisation-atlas/classifications.mjs`](../../tools/decentralisation-atlas/classifications.mjs).

Base: `f81ae7e6` (origin/main), migration tip `134_creator_view_tracking`,
134 up migrations, **450 classified tables** (449 migration tables + the
`schema_migrations` runner ledger table, flagged `source: "runner"`).

This atlas is the authority register for GF-D00-01 (Decentralisation Atlas,
owner Forge; mission section 15 of `docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md`).
It answers, for every table in the Greenfield schema: who writes it, who
owns it, what privacy class it is, and whether it may move when an account
migrates between nodes. It is a **policy register, not a transfer
implementation**: nothing here moves data. The transfer and cutover design
(GF-D02-01, GF-D05+) must enforce these classes, including the per-row
conditions in `rowLevel`.

## Master / Child (founder-accepted direction)

From MODULA_MASTER_ARCHITECTURE v2026.12.03.2 and the migration report
(`~/workspace/migration/REPORT.md` section 8):

- **Master** = logical control plane: node registry, trust roots / key
  rotation, signed discovery, home-node authority directory, migration
  coordination and receipts, emergency revocation. The Master must NOT hold
  private child data, proxy normal traffic, or share one DB or signing key
  across nodes.
- **Child** = independent data-plane runtime: own Postgres, storage, API,
  workers, keys, backups.
- **Portable principal**: `principal_id` is the stable global identity,
  distinct from node-local `account_id` (which may differ after relocation).
  Handles may need qualification and are not guaranteed globally unchanged.
  Account ID is NOT portable. No custom DID method (ADR-007 stands).
- **MX stages**: MX-00 Explain, MX-01 Observe, MX-02 Testnet,
  MX-03 Limited rollout, MX-04 General support. Cutover is a *proposed*
  13-state / 11-step design, not an implementation.

## Enums

**Privacy** (`definitions.privacy` in the JSON):

| Class | Meaning |
|---|---|
| `public` | Public content by default; may still carry a `rowLevel` restriction (only public rows replicate). |
| `account-private` | Owned by one account; moves only with that account and only if `replication` allows. |
| `secret` | Credential / key / token material. Never replicable, never exported, never logged. |
| `internal` | Platform / operator state with no user content (ledgers, authority maps, audit events, runbooks). |

**Replication** (`definitions.replication`):

| Class | Meaning |
|---|---|
| `replicable` | May move to the destination node (subject to any `rowLevel` condition). |
| `metadata-only` | Only hashes, counts, existence, timestamps, public keys, schemas or public metadata move; the underlying content does not. |
| `non-replicable` | Must not move. Re-created, re-issued, re-authorised or re-established at the destination, or stays behind. |

**Writer**: `greenfield-api`, `greenfield-worker`, `api+worker`, `system`
(no application-service writer observed; written by migrations, seeds, DB
functions/triggers, or the migrator/runner).

**Owner**: one of 25 domains: accounts, ai, atproto, auth, billing, calls,
connections, data-platform, developer, discovery, gubic, intelligence,
mail, media, messaging, modules, moliboo, newsroom, notifications,
platform, registry, search, social, support, system.

## Distribution (generated 2026-12-03, base f81ae7e6)

- Privacy: public 79, account-private 197, secret 28, internal 146.
- Replication: replicable 110, metadata-only 87, non-replicable 253.
- Writers: greenfield-api 341, greenfield-worker 27, api+worker 55,
  system 27 (26 migration/seed/DB-function tables + the runner ledger).
- 29 tables carry a `rowLevel` condition; 9 tables carry a `needsDecision`.

## Acceptance test

Private messages, private notes (incl. Vault Notes module records),
secrets, and private media are **non-replicable**. Verified by the test
suite (`tools/decentralisation-atlas/generate.test.mjs`):

- `greenfield_conversation_messages` and every message-adjacent table
  (attachments, edits, mentions, pins, reactions, saved, scheduled):
  account-private / non-replicable.
- `greenfield_module_records` (incl. Vault Notes content) and
  `greenfield_module_record_media_bindings`: account-private /
  non-replicable. There is no separate notes table; notes live in module
  records.
- Secret tables (28), e.g. `greenfield_moliboo_genesis_dna` (holds
  `dna_seed`), passkeys, TOTP, recovery codes/tokens, session tokens,
  mailbox/connection/provider credentials, module secret refs, install
  codes, push tokens, web-push p256dh/auth, signalling tickets:
  secret / non-replicable.
- `attachments` and `greenfield_message_attachments`:
  account-private / non-replicable.
- `post_media` and `profile_media` are public / replicable **only with a
  `rowLevel` condition**: only media of public posts / public profiles
  replicates. Private post/profile media does not move. The transfer
  implementation must enforce the condition per row; the table-level class
  alone is not sufficient.

## Policy positions baked into the atlas

- **Mailbox** (`needsDecision: mailbox`): mailbox tables are
  non-replicable. The mailbox is a first-class domain, account-bound, not
  automatically part of node replication (V2). Contents/attachments move
  only with explicit separate approval; provider credentials, passwords
  and reusable tokens never auto-transfer. **Address continuity IS
  guaranteed**: `@modula.digital` addresses (and future phone numbers) are
  independent of the home node, so moving between nodes must not require
  changing email address or telephone number (founder decision 2026-12-03
  20:01, V3 EXT-024). The move / re-provision / leave-behind mechanics are
  still open.
- **Module licences**: categorically non-transferable (V2). Fresh install
  on the destination from verified releases, with a fresh permission
  review. Repurchase vs free reissue is NOT established. Installations are
  non-replicable; entitlements are non-replicable (re-issued at the
  destination). Licence evidence (`greenfield_module_license_evidence`) is
  metadata-only — verification evidence, not a licence grant.
- **Module record shares / references**: `metadata-only`. Authorised
  references are preserved (V3 EXT-020); the underlying records do not
  move unless their own class allows.
- **Moliboo certificates** (`needsDecision: moliboo-certificate`): the
  atlas claims NO certificate continuity. V2 says the certificate domain
  is explicitly not established (issuer/schema/registry/issuance/
  transfer/verification all null), and V2 `concept_history` says the
  Certificate of Origin / digital birth certificate "were prior ideas
  only", but Genesis (PR #211, live in production) issues real
  `MLB-CERT-*` Certificates of Origin. This conflict needs a founder
  decision before any ceremony or transfer scoping proceeds.
- **Moliboo identity** (`needsDecision: moliboo-identity`): appearance,
  identity, memory, capabilities, assets and certificates are separate
  domains, not one transferable object (V3 section 6). Memory portability
  needs a separate contract (V3 EXT-043); identity portability is not
  established.
- **Creator ledger** (`needsDecision: creator-ledger`): not named as
  portable anywhere in V2; DIMON is deferred and is explicitly not a
  migration prerequisite. Move / re-issue / leave-behind undecided.
- **Principal format** (`needsDecision: principal-format`): `principal_id`
  is the stable global portable identity; the exact format is D02 design
  work and must reconcile with ADR-007 (no custom DID method).
- **Preferences** (notification, appearance, board layout, call settings,
  messaging privacy, quick replies, AI account prefs, premium prefs,
  Kaizen settings toggles): account-private / replicable.
- **Social graph** (follows, blocks, mutes, follow requests, community
  memberships): account-private / replicable.
- **Per-row visibility**: posts (`audience` public/followers/private),
  profiles (`visibility` public/followers/teams/private), stories
  (public/followers/close), module records (private/teams/followers/
  public/system), domain events (public/account/actor/internal/
  restricted). Only public-visibility rows replicate, recorded in
  `rowLevel` on each affected table.

## How to add a table

1. Add the table to the schema via a migration as usual.
2. Add a rule (or an override, for a table that differs from its family)
   in `tools/decentralisation-atlas/classifications.mjs`. If the
   api-atlas source scan finds no application write site for the table,
   also add a `WRITER_FALLBACKS` entry with the evidence for its writer.
3. Regenerate: `pnpm decentralisation:atlas`.
4. Commit the regenerated `docs/architecture/decentralisation-atlas.json`
   alongside the change.

CI (`decentralisation-atlas` job in
`.github/workflows/api-atlas-contract-drift.yml`) runs the generator in
`--check` mode and the test suite; it fails when a migration table has no
classification, when a classification/fallback entry is stale, when the
committed atlas differs from a regeneration, or when any test fails.

## Judgement calls and open questions

- **Unproven writers** (flagged in `writerFallbackReason` on the affected
  tables): `reels` has no write site anywhere in the tree (only reads and
  seed mentions); `greenfield_commerce_invoices`,
  `greenfield_creator_ledger_entries` and
  `greenfield_external_billing_receipts` have only reads in source, so the
  API writer is judged by domain, not observed. These need a code owner to
  confirm the real writer.
- **Dynamic table names**: `post_likes` / `post_reposts` are written
  through a kind-to-table switch in `domains/posts/writes.ts`, which the
  api-atlas usage scan cannot match; the API writer is recorded from the
  call site.
- **Seed / catalogue tables** (Moliboo items, buffs, quests, skills,
  characters; premium catalogue/tiers/capabilities; engine registrations;
  reserved handles/identifiers; event schema registry): classified
  `writer: system` because they are seeded by migrations and only read by
  the application. If a runtime admin flow ever writes them, the fallback
  must be replaced.
- **Authority principals** (`greenfield_publisher_release_authority_principals`):
  no write site anywhere; read by DB functions in migration 092. Treated
  as operator/migration-managed static data.
- **Five open decisions** are recorded in `needsDecisions` in the JSON
  (mailbox, moliboo-certificate, moliboo-identity, creator-ledger,
  principal-format). The atlas takes a conservative position on each
  (non-replicable / no continuity claimed) until the decision lands —
  with one deliberate exception: `greenfield_moliboo_genesis_instances`
  is `replicable`, because Moliboo identity moves with the account (V3
  EXT-040); the `moliboo-identity` flag marks the portability contract
  itself as still open.

## Evidence summary

- Table enumeration: 449 live tables parsed from the 134 up migrations
  (CREATE / DROP / RENAME applied in order), cross-checked against a
  disposable Postgres (postgres:16) with all 134 migrations applied:
  parsed set and live DB set identical. Also cross-checked against
  `tools/api-atlas migrationIntroductions()` (449) inside the generator.
- Writer evidence: `tools/api-atlas scanAllTableUsage()` over the source
  tree (308 api-only writes, 27 worker-only, 55 both, 34 reads-only,
  23 no evidence). The remaining 57 tables carry a documented
  `WRITER_FALLBACKS` entry with its evidence; the generator fails on a
  stale or missing fallback.
- The api-atlas drift check in the generator fails on any table-like
  source reference with no migration and no classification. Known
  exclusions: `*_claim` names are SQL functions, and `modula_mailboxes`
  is a MariaDB table in the mail stack, not a Greenfield Postgres table.
