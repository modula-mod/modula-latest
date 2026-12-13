# DIMON slices 5–6 — canonical asset metadata, external adapter seam, and the blockers

**Date:** 2026-12-13 · **Status:** inactive preparation. DIMON is not active
yet. No token, coin, wallet, balance, price, mint, transfer, live or test
network, contract, key material, route, UI or promotion exists in this work,
and nothing here is a claim that any of it functions.

Andrei accepted DIMON preparation slices 1–6 on 2026-12-13. This document
covers slice 5 (canonical metadata) and slice 6 (chain-agnostic adapter
interface) as far as they can honestly go **without a migration**: the
migration tip is fenced and no number is available to take unilaterally, so
every part that needs storage is designed and named as a blocker rather than
simulated in a table that means something else.

Absolute lines, unchanged: a bonded Personal is never sold, transferred or
mirrored; essentials stay free; nothing buys bond, care, intelligence, memory,
permissions, verification or reach; no RNG gambling; no floor-price or
portfolio UI; no fake currencies, balances, wallets, transfers, mining,
staking or blockchain presented as functioning.

## Slice 5 — what landed

`packages/dimon-contracts/src/asset-metadata.ts`:

- `modula.moliboo.wardrobe-asset-metadata.v1`, one subject kind only
  (`wardrobe-cosmetic-edition-copy`): copy and edition registry ids, the P0
  catalogue id, name, cosmetic slot, copy number, supply cap, creator
  (official, or an opaque public registry id — never an account id), art
  SHA-256 and media type, sorted unique traits, resale royalty (platform
  1000 basis points fixed in v1, creator 0–1500, official pieces 0), licence
  reference and digest, pinned `editionIssuance`, and
  `competitiveEffects: 'none'`.
- A bonded Personal, DNA, a certificate of origin, a character, an essential,
  an earned piece, Awakening and a Specialist unlock have no kind in the
  schema, so they cannot be described by it. Character slots and non-cosmetic
  catalogue ids are refused too.
- No personal data and no commercial state: no account id, holder, address,
  price, access or listing. Changing how a piece is offered never rewrites
  what it is.
- Unknown fields are rejected, never dropped, at every level. A new field
  means a new schema version.
- **Canonicaliser decision:** new asset metadata uses the strict
  `canonicalMutationJsonStringify` from `@modula/greenfield-protocol` (NFC,
  safe numbers, `-0` folded, plain objects, code-point key order). The
  historical `canonicalJsonStringify` stays with Genesis and marketplace
  certificates and the P0 catalogue `metadataHash`, so no existing hash
  changes representation. Tests pin a golden canonical document and digest,
  prove key and trait order do not matter, prove NFD and NFC text digest
  alike, and prove the historical canonicaliser would have disagreed — the
  reason the choice had to be written down before any digest is stored.
- The digest is computed only. Nothing persists or serves it.

Decisions accepted 2026-12-13, applied here:

- **Canon frozen, and out of this schema.** First 100 canon, Legends
  #101–115 non-wearable, Series 2 #116–215 draft, Pebble #010, never
  renumber. Citizens are not wardrobe: no character id, character slot or
  character kind fits v1, Legends cannot become wearable through metadata,
  and Series 2 draft status is untouched. Seeding remains its own explicit
  go.
- **OD-007.** The Genesis non-transferable birth record stands as
  established; NFT and licence certificates remain unestablished. A metadata
  digest and an adapter reference certify nothing, reference no Genesis
  record, and must never be presented as certificates.
- **Wardrobe UI only with server rows.** This work has no UI at all, and a
  metadata document may only be derived from registry rows — never
  client-only sprite ids. The test fixture is synthetic and is not a
  catalogue piece.
- **Creator editions.** Official numbering is Modula-only; creator runs are
  registry-numbered, reviewed and under binding caps. V1 pins
  `numberingAuthority: 'modula-registry'`, `reviewed: true` and
  `supplyCapBinding: true`, and refuses a copy number above the cap. The
  parser requires the assertion; slice 3 storage must prove it, with a
  review state and a supply cap that can never rise, before any digest is
  persisted. Pricing bounds and free creator runs are listing rules, not
  metadata — no price field exists here.
- **Dimon Blockchain is separate.** Andrei's own-chain direction lives in its
  own repository and amends the earlier established-L2 recommendation. No
  chain code, validator, coin or network client belongs in this repository;
  the chain-agnostic seam below is all GreenField holds, and it names no
  network.

Honest limit: v1 covers the current cosmetic catalogue namespace
(`moliboo.item.<slug>`). No cosmetic edition copy row exists yet (slice 3),
and no wardrobe art row carries a blob digest yet (slice 4), so no real row
can satisfy this schema today. If slice 3 mints a different namespace, v1 is
revised **before** the first digest is persisted, or a v2 is cut — never a
silent reinterpretation of a stored digest.

### Slice 5 blockers — storage, idempotency, outbox

1. **Digest column.** Storing `metadata_schema`, `metadata_digest` and the
   canonical document beside a cosmetic edition copy needs the slice 3 copy
   table and a migration number. Neither exists. A digest computed on read
   from mutable rows would be theatre, so none is offered.
2. **Marketplace idempotency keys.** Not clean without a migration. The
   proven pattern in this codebase is key **plus payload hash** (Finance,
   usage events), scoped to an actor and an operation, with the first
   response replayable and a reused key with a different payload refused.
   No existing table holds that: `greenfield_moliboo_events` is a game event
   log — `UNIQUE (account_id, idempotency_key)`, free-text `event_type`,
   `SELECT, INSERT` grants, no operation scope, no payload hash column, no
   status and no response — and admin marketplace actions have no account to
   scope to. Pressing it into service would mean a marketplace write could
   collide with a skill-use key, a replay could not return the first result,
   and a concurrent duplicate would abort the whole transaction on a unique
   violation rather than resolve. What is needed: a dedicated idempotency
   table (`actor_ref`, `operation`, `idempotency_key`, `payload_hash`,
   `status`, `response`, `created_at`, `expires_at`, unique on the first
   three), route schema changes, and an atlas recapture. It also belongs
   after the P0 catalogue fence lands, since both touch the same service.
3. **Domain/outbox events for marketplace actions.** Also not clean.
   `OutboxRepository.enqueue` writes an `outbox_events` row **and** a
   `background_jobs` row, and the worker throws `Unsupported job type` for a
   type it does not handle — so enqueuing marketplace events today would
   manufacture failing, retrying, dead-lettering jobs, and the outbox drain
   would do the same for rows inserted directly. A no-op handler to silence
   that would be a fake consumer. What is needed first: a decision on who
   consumes marketplace events (search, notifications, provenance export),
   event schema registry entries, a real worker handler, and a retention
   rule — then the enqueue, inside the same transaction as the domain write.

## Slice 6 — what landed

`packages/dimon-contracts/src/external-asset-adapter.ts`: types and one
interface, `ExternalAssetAdapter`, with `linkAddress`, `mintEditionCopy`,
`transferCopy`, `readOwnership` and `reconcile`.

- Chain-agnostic by construction: opaque network, address, contract, token
  and transaction references; finality as a state, not a block count; no
  currency, amount, price, balance or custody field anywhere. No network is
  named or chosen — an established chain and a separately governed DIMON
  chain, if that vision is ever built and authorised, would both sit behind
  this seam, and neither exists today.
- Only a v1 metadata document can be mirrored, and the whole document travels
  with the request so an implementation must recompute the digest and refuse
  a mismatch.
- Every mutating request carries an idempotency key. Proof of control is an
  opaque reference; no key material crosses the interface.
- GreenField's registry stays authoritative for what the app shows and wears.
  `reconcile` returns `match`, or `mismatch`/`unknown` with the single action
  `fail-closed`. An external read alone never dresses a Moliboo.
- The only implementation anywhere is a fake inside
  `services/greenfield-api/tests/dimon-slices-5-6.test.ts`. It is not exported,
  not wired, holds no state beyond one test, and proves only that the shapes
  compose: link, mirror, replay without a second write, digest refusal,
  transfer, ownership read, and fail-closed reconciliation.

### `external_asset_refs` — design only, no migration

Append-only observations, one row per state a copy is seen in, so provenance
keeps its history including its mistakes. A row is never updated; a new row
supersedes it.

| Column | Notes |
|---|---|
| `ref_id` | PK, UUID-shaped text |
| `copy_id` | FK to the slice 3 cosmetic edition copy table **only**. No Genesis, character, item or account FK exists in the table, so a bonded Personal is unreferenceable by construction, as in migration 112 |
| `registry_id` | The copy's registry id at observation time, checked against the copy row |
| `network_id` | Opaque text, from a governed network registry — never free text from a client |
| `contract_ref`, `token_ref` | Opaque text |
| `transaction_ref` | Nullable until a submission exists |
| `confirmation_state` | `submitted \| pending \| confirmed \| final \| failed \| reorganised` |
| `metadata_schema`, `metadata_digest` | Digest `^[0-9a-f]{64}$`; must equal the copy's stored digest |
| `source` | `adapter-submission \| adapter-read \| reconciliation` |
| `supersedes_ref_id` | Nullable self-FK; the chain of observations |
| `idempotency_key`, `payload_hash` | For submissions; unique per network and operation |
| `observed_at`, `created_at` | Timestamptz |

Constraints and rules for whoever writes that migration: an append-only
trigger rejecting `UPDATE` and `DELETE` (the 112 transfers pattern); a partial
unique index so one copy has at most one live (`confirmed`/`final`) reference
per network, and one `(network_id, contract_ref, token_ref)` can never point
at two copies; `SELECT, INSERT` grants only; no address column in this table
(address linking is its own revocable table, with its own erasure rule, so
deleting a link never rewrites provenance); no personal data at all; and
export/deletion coverage decided in the same migration, because an external
hash makes that decision irreversible. Slice 1's retention rule comes first.

## Gates that still stand

Nothing here clears issuance, promotion, sale, custody, trading, staking,
earnings claims or minor access. Before any implementation: counsel on
classification, entity and authorisation (UK MLR/FSMA, EU MiCA), the Apple
question of whether wearing a mirrored garment is viewing or unlocking,
store payment rails, refunds against irreversible transfers, lost keys
against registry entitlement, tax and platform reporting, and an adults-only
age gate. A test-network prototype, if it ever happens, is a separate
authorised slice after slices 1–6 and that store answer — synthetic edition,
no value, no public claim.

Merge, deploy, publishing, registry and production each need their own
authorisation. AI review is never a second human approver.
