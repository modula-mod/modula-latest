# DIMON slices 5–6 — canonical asset metadata, external adapter seam, and the blockers

**Date:** 2026-12-13 · **Status:** inactive preparation. DIMON is not active
yet. No token, coin, wallet, balance, price, mint, transfer, live or test
network, contract, key material, route, UI or promotion exists in this work,
and nothing here is a claim that any of it functions.

Andrei accepted DIMON preparation slices 1–6 on 2026-12-13. This document
covers slice 5 (canonical metadata) and slice 6 (Dimon adapter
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
  (official, or a public registry id in its own
  `modula:moliboo:creator:` namespace, an account-UUID-shaped suffix
  refused), art SHA-256 and media type, sorted unique traits from a closed
  vocabulary, resale royalty (platform
  1000 basis points fixed in v1, creator 0–1500, official pieces 0), licence
  reference and digest, pinned `editionIssuance`, and
  `competitiveEffects: 'none'`.
- A bonded Personal, DNA, a certificate of origin, a character, an essential,
  an earned piece, Awakening and a Specialist unlock have no kind in the
  schema, so they cannot be described by it. Character slots and non-cosmetic
  catalogue ids are refused too.
- No personal-data or commercial-state field: no account id, holder,
  address, price, access or listing. Changing how a piece is offered never
  rewrites what it is. Review (2026-12-13) proved the first trait shape
  broke this: free-form keys accepted `holder_account_id`, `account_id`,
  `price` and `buff` with free-text values, and the creator id accepted a
  bare account UUID. Fixed before v1 was pinned and before any digest was
  persisted, by a **closed trait vocabulary** rather than a bypassable
  denylist: the four descriptive P0 catalogue columns that are not already
  top-level fields — `family` (slug), `setId` (`moliboo.outfit.<slug>`),
  `iconKey` (slug), `palette` (at most eight upper-case colours,
  comma-joined in row order) — each with its own value shape, none of which
  admits whitespace or an account UUID. Rarity, access, sort order, unlocks
  and buffs have no key; a new trait key means a new schema version. The
  creator id must be `modula:moliboo:creator:<registry-minted id>` and a
  UUID-shaped suffix is refused, so neither a bare nor a re-prefixed account
  id parses.
- **Derivation rule**, because a parser proves shape, not provenance: a
  document is built only from the reviewed registry and catalogue rows for
  the copy. `name` is the one free-text field (1–80 characters, as in
  migration 083) and is that reviewed row's name verbatim — never caller
  text, a holder, a profile or a listing title — and review must refuse a
  row name carrying personal data, a price or an effects claim. Traits are
  each non-null descriptive column of that row; registry and creator ids are
  the registry's own minted columns, never copied from, derived from or a
  hash of an account id. Slice 3 storage must keep those columns separate
  and prove the derivation before a digest is persisted. On untrusted input
  the parser guarantees the closed shape; it cannot judge what a reviewed
  name means, and nothing here claims it can.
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
- **Dimon Blockchain is separate, and Dimon is our own blockchain.**
  Andrei corrected this on 2026-12-13: nothing to do with Ethereum or
  others — forking a foundation is acceptable in the Dimon Blockchain
  repository, but the identity and address format are Dimon's own, never
  the same addresses as another chain. So nothing in this work assumes
  Ethereum, EVM, ERC-721/1155 or any other token standard, an Ethereum
  address, or an established layer 2; the earlier established-L2
  recommendation is superseded, not an option this seam keeps open. No chain
  code, validator, coin or network client belongs in this repository. The
  seam below is all GreenField holds: opaque references whose format the
  Dimon Blockchain repository owns, and no Dimon network named or chosen.
  The canonical metadata above is chain-free altogether — a GreenField
  registry document and a SHA-256 digest, with no address, collection or
  token field.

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

- Dimon-only, and opaque to GreenField: network, address, collection, token
  and transaction references are strings GreenField neither parses nor
  validates, whose identity and address format the separate Dimon
  Blockchain repository owns; finality is a state, not a block count; no
  currency, amount, price, balance or custody field anywhere. There is no
  contract reference, token standard, address shape or layer-2 assumption
  to inherit, and no Dimon network is named or chosen — if the own-chain
  vision is ever built and authorised, this seam is where GreenField would
  meet it, and it does not exist today.
- Only a v1 metadata document can be mirrored, and the whole document travels
  with the request so an implementation must recompute the digest and refuse
  a mismatch.
- Every mutating request carries an idempotency key scoped to its operation,
  and an observation names its `operation`
  (`mint-edition-copy | transfer-copy | read-ownership | reconcile`),
  because a submission source alone cannot tell a mint from a transfer.
  Proof of control is an opaque reference; no key material crosses the
  interface.
- GreenField's registry stays authoritative for what the app shows and wears.
  `reconcile` returns `match` only for a `final` read, or
  `mismatch`/`unknown` with the single action `fail-closed`:
  `submitted`/`pending`/`confirmed`/`failed`/`reorganised` are `not-final`,
  and `not-found` (an answer holding no such copy) is never conflated with
  `unavailable` (no answer). A Dimon read alone never dresses a Moliboo.
- The only implementation anywhere is a fake inside
  `services/greenfield-api/tests/dimon-slices-5-6.test.ts`. It is not exported,
  not wired, holds no state beyond one test, and proves only that the shapes
  and the inherited rules compose: link, mirror, transfer, ownership read
  and fail-closed reconciliation; operation-scoped idempotency on **all
  three** mutations (the same key and payload replays the first result
  exactly — a replayed transfer is that transfer's result, not
  `not-current-holder` — and the same key with a different payload refuses
  with no second write); digest refusal; and reconcile `not-final` for every
  state short of final, `unavailable` and `not-found` as distinct unknowns.
  Review (2026-12-13) caught the first fake implementing idempotency for
  minting only and never exercising `not-final` or `unavailable`; the fake
  now has one `once` rule every mutation goes through.

### `external_asset_refs` and `external_asset_bindings` — design only, no migration

Review (2026-12-13) proved the first design could not be built as written:
append-only rows that are never updated, plus partial unique indexes for one
live (`confirmed`/`final`) reference per copy per network and one external
token never pointing at two copies. A Postgres partial-index predicate cannot
know an old row was superseded, so the second confirmed observation of a
transfer would be rejected by the index meant to protect it. Uniqueness
therefore lives on a separate, mutable **binding** row, and observations
carry no uniqueness except their own id and their submission idempotency.

`external_asset_bindings` — one row per copy mirrored on one Dimon network,
created by the first accepted submission and never deleted or rebound:

| Column | Notes |
|---|---|
| `binding_id` | PK, UUID-shaped text |
| `copy_id` | FK to the slice 3 cosmetic edition copy table **only**. No Genesis, character, item or account FK exists in either table, so a bonded Personal is unreferenceable by construction, as in migration 112 |
| `network_id` | Opaque Dimon network text, from a governed Dimon network registry — never free text from a client, never another chain's network |
| `collection_ref`, `token_ref` | Opaque Dimon text. No contract, token standard or address shape is assumed or parsed |
| `current_ref_id` | NOT NULL; the observation that is current now |
| `created_at`, `updated_at` | Timestamptz |

- `UNIQUE (copy_id, network_id)` — one binding per copy per network, however
  many observations follow.
- `UNIQUE (network_id, collection_ref, token_ref)` — one Dimon token can
  never be bound to two copies, across any number of observations.
- `UNIQUE (binding_id, network_id)`, and the composite FK
  `(current_ref_id, binding_id)` → `external_asset_refs (ref_id, binding_id)`,
  `DEFERRABLE INITIALLY DEFERRED`, so the current observation is always an
  observation of this binding and the initial transaction can insert the
  binding (ids pre-generated) before its first reference.
- No live flag: what is current, and whether it is `final`, is read from
  `current_ref_id`. A `failed` or `reorganised` current observation leaves
  the binding in place and fails closed; deleting, rebinding or moving a
  copy to a different collection is a governed recovery decision with its
  own migration, never an adapter retry.

`external_asset_refs` — append-only observations, one row per state a binding
is seen in, so provenance keeps its history including its mistakes. A row is
never updated; a new row supersedes it. Copy, collection and token are not
repeated here: they are the binding's, joined when a reference is read, so an
observation cannot disagree with its binding about what it observes.

| Column | Notes |
|---|---|
| `ref_id` | PK, UUID-shaped text |
| `binding_id`, `network_id` | Composite FK → `external_asset_bindings (binding_id, network_id)`, deferred like its pair. `network_id` is repeated only so submission idempotency can be unique per network in this table, and the composite FK makes disagreement impossible |
| `transaction_ref` | Opaque Dimon text, nullable until a submission exists |
| `confirmation_state` | `submitted \| pending \| confirmed \| final \| failed \| reorganised` |
| `metadata_schema`, `metadata_digest` | Digest `^[0-9a-f]{64}$`; an insert trigger joins binding → copy and refuses a digest that is not the copy's stored digest |
| `operation` | `mint-edition-copy \| transfer-copy \| read-ownership \| reconcile` — the column the first design lacked, although its idempotency was said to be unique per network and operation |
| `source` | `adapter-submission \| adapter-read \| reconciliation`, check-constrained to its operations (submission is mint or transfer, read is read-ownership, reconciliation is reconcile) |
| `supersedes_ref_id` | Nullable; composite FK `(supersedes_ref_id, binding_id)` → `(ref_id, binding_id)`, so an observation can only supersede an observation of the same binding |
| `idempotency_key`, `payload_hash` | Both present on an `adapter-submission` row, both absent otherwise (check constraint) |
| `observed_at`, `created_at` | Timestamptz |

- `UNIQUE (ref_id, binding_id)` for the two composite FKs above.
- Partial `UNIQUE (network_id, operation, idempotency_key) WHERE
  idempotency_key IS NOT NULL`. This one is buildable where the old two were
  not, because a key belongs to the initial submission row alone:
  confirmation progression arrives as read or reconciliation observations
  with no key, so nothing legitimate ever inserts the key twice. A replay
  looks the key up, compares `payload_hash`, and returns that submission's
  reference joined to its binding; a different hash is the conflict refusal;
  a concurrent duplicate loses on the index and re-reads rather than writing
  a second time.
- An append-only trigger rejecting `UPDATE` and `DELETE` (the 112 transfers
  pattern), and `SELECT, INSERT` grants only.

Moving the current observation, in one transaction: lock the binding row
`FOR UPDATE`, insert the new observation superseding `current_ref_id`, then
update `current_ref_id` and `updated_at`. A binding update trigger refuses
any other column change and refuses a new current reference that does not
supersede the previous one, so a stale or forked observation can be recorded
in history but can never become current; grants are `SELECT, INSERT` plus
`UPDATE (current_ref_id, updated_at)`. Initial mint races resolve on the
binding uniques inside the same transaction as the first observation, so a
losing transaction leaves no orphan reference.

No address column in either table. Address linking is its own revocable
table, with its own erasure rule so deleting a link never rewrites
provenance, its own operation-scoped idempotency
(`UNIQUE (network_id, operation, idempotency_key)` with a payload hash,
operation `link-address`), and the Dimon address held as opaque text in
Dimon's own format — GreenField stores and compares it, and never parses it
or accepts another chain's address in its place. No personal data in the
binding or reference tables at all; export/deletion coverage decided in the
same migration, because an external hash makes that decision irreversible.
Slice 1's retention rule comes first.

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
