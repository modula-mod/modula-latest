# Moliboo Marketplace — server design note

**Status:** server side only, PR open (unmerged). Migration **112**.
**Source of truth:** `~/workspace/user/files/MOLIBOOS_complete_ecosystem.md`
(Marketplace §10, certificates §4, Registry §5, monetisation §12).
**Companion build:** Moliboo Genesis + birth certificate (PR #211, migrations
099–100) — this build reuses its certificate hash/verify pattern and shares
the `MLB-CERT-` namespace.

## What it is

A marketplace where users discover, adopt and collect Moliboos, acquire
accessories and limited editions, and where creators can publish
community-designed characters after review. Personal Genesis companions are
**not** part of it: they are non-transferable and can never be adopted, sold
or listed.

## Data (migration 112)

| Table | Purpose |
|---|---|
| `greenfield_moliboo_creator_characters` | Creator submissions (`MLB-CRT-[UUID]`), status draft/submitted/approved/rejected/published. Separate from `greenfield_moliboo_characters` — approval makes a character marketplace-eligible, never official. |
| `greenfield_moliboo_marketplace_editions` | Limited-edition runs (`MLB-EDT-[UUID]`), distribution model, rarity, supply 1–10000, claimed count, status. |
| `greenfield_moliboo_marketplace_edition_copies` | Numbered copies 1..supply_total, UNIQUE per edition; one copy per account per edition. |
| `greenfield_moliboo_marketplace_listings` | Listings (adoption/accessory/limited_edition/creator). Exactly one target, enforced by CHECK. Price recorded only (`price_amount_minor` + `price_currency`, default GBP). |
| `greenfield_moliboo_marketplace_accessories` | Marketplace metadata for an accessory: `item_id` → `greenfield_moliboo_items` (name/slot/rarity already live there since migration 083 — not duplicated), sku, price, distribution, active. |
| `greenfield_moliboo_marketplace_accessory_ownership` | Account + accessory, UNIQUE; source listing recorded. |
| `greenfield_moliboo_marketplace_adoptions` | One adoption per account per character (per edition for limited). References its certificate. |
| `greenfield_moliboo_marketplace_certificates` | Adoption / authenticity / ownership / creation / limited-edition certificates (`MLB-CERT-[UUID]`). Hash over immutable fields only; nullable Ed25519 signature; one-update-only guard (same pattern as Genesis 099). |
| `greenfield_moliboo_marketplace_transfers` | Append-only provenance log. Adoption writes the first entry (`from_account_id` NULL = first issue). |

The adoption ↔ certificate reference is circular by design (each points at
the other, neither nullable), so both foreign keys are `DEFERRABLE INITIALLY
DEFERRED`: both rows are inserted in one transaction and checked at COMMIT.

Acquiring an accessory or adopting a character also grants the underlying
item in `greenfield_moliboo_inventory` with source `'marketplace'` (added to
the source CHECK by this migration), so the adopted character / accessory
can be equipped through the existing `PUT /v1/me/moliboos/outfit`. There is
no second equip path.

## Endpoints (20)

Public: `GET /v1/moliboos/marketplace/listings` (+ `/:listingId`),
`GET /v1/moliboos/marketplace/editions` (+ `/:editionId`),
`GET /v1/moliboos/marketplace/accessories` (+ `/:accessoryId`),
`GET /v1/moliboos/marketplace/certificates/:certificateId` (verification,
QR target — registry facts only).

Authed: `POST /v1/me/moliboos/marketplace/adoptions`,
`GET /v1/me/moliboos/marketplace/adoptions`,
`GET /v1/me/moliboos/marketplace/accessories`,
`POST /v1/me/moliboos/marketplace/accessories/:accessoryId/acquire`,
`POST /v1/me/moliboos/marketplace/creator-characters`,
`GET /v1/me/moliboos/marketplace/creator-characters`,
`POST /v1/me/moliboos/marketplace/creator-characters/:id/submit`.

Admin (`admin:ops`): `GET /v1/admin/moliboos/marketplace/creator-characters`
(review queue), `POST .../creator-characters/:id/review`,
`POST /v1/admin/moliboos/marketplace/listings`,
`POST /v1/admin/moliboos/marketplace/editions`,
`POST /v1/admin/moliboos/marketplace/accessories`,
`POST /v1/admin/moliboos/marketplace/certificates/:certificateId/signature`
(apply an externally-made signature, verified against a registered ACTIVE
key — the server can never create a signature).

## Hard boundaries

- **NO payments.** No payment, checkout, charge, refund or wallet code;
  no transactions/payments table. A priced listing records a price only.
  Adopting or acquiring a priced listing returns `409
  PURCHASE_NOT_AVAILABLE` ("payment is not wired yet"). The purchase step
  needs Andrei's decision and a separate build.
- **Genesis is never adoptable.** No Marketplace table references a Genesis
  instance, and `adopt()` rejects any `MLB-GEN-` id outright.
- **Creator ≠ official.** Approval mints a `creation` certificate (§4.4)
  and makes the character listable; it never inserts into the official
  catalogue.
- **Limited editions are race-safe.** Claims serialise on a per-edition
  advisory lock inside one transaction; the per-edition UNIQUE on
  `edition_number` is the final backstop.

## Migration ordering

Migration 112 claims the next free number at branch time. Numbers 104–111
belong to open PRs (#222=104, #223=105, #226=106, #229=107, #225=108,
#230=109, #231=110, #232=111), so the GF-SIGN-02 ordering guard fails on
those gaps until they land. That is expected and disclosed in the PR.
