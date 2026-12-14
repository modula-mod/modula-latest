# DIMON slices 1–2 — export/deletion coverage and stub hygiene

**Date:** 2026-12-13 · **Type:** inactive preparation. No migration, no token,
coin, wallet, balance, price, mint, network, contract, key material,
publishing, deploy or production touch. **A bonded Personal Moliboo is never
sold, transferred or referenced by any marketplace or asset row.** Companion:
`dimon-slices-5-6-external-asset-refs.md` (canonical metadata and the
inactive adapter seam, merged first).

Andrei's direction (2026-12-13): DIMON is Modula's future cryptocurrency,
wardrobe will link to actual NFTs, and Dimon is its **own** blockchain in its
own repository — nothing to do with Ethereum or any other chain, no EVM
dependence, no reused addresses or identity. Preparation in GreenField means
stable identifiers, honest registries and clean seams. It never means a fake
currency, balance, wallet, transfer or chain presented as functioning. See
the ADR-009 addendum.

## Slice 1 — what export now covers

One reader, `services/greenfield-api/src/domains/account-export/moliboo-data.ts`,
serves both export paths so they cannot drift: the on-demand account export
(Genesis keeps its legacy `moliboo` shape, the rest rides in `molibooData`,
sections capped at the existing 1000 with `truncated` flags) and the
Greenfield core data-request artifact (`moliboo`, unbounded), which
previously carried no Moliboo data at all.

Exported, always scoped to the requesting account: Genesis instance, DNA and
certificates; care actions; inventory; saved outfits; equipped looks; active
buffs; Moliboo events; quest progress; friendship; mascot progress; own
creator characters; marketplace adoptions; held edition copies (with edition
registry id and supply); accessory ownership (with item id and sku);
certificates reached only through own adoptions, held copies or creator
characters; and transfers where this account is a party.

Never exported: the DNA seed, certificate signatures, event idempotency
keys, a reviewer account id, and the account id on the other side of a
transfer (only this account's role — received or not, first issue or not —
is selected, in SQL, so the other id never leaves the database). Catalogue
prices are not exported because no purchase path exists; a price column in
an export would imply a transaction that never happened. Mascot progress is
opaque client-written state: it is the account's own data so it is exported,
but no number inside it is a server balance and no server code may honour
one. The reader is plain SELECTs only, so an export still cannot birth a
companion for an account that has none.

## Slice 1 — what deletion now erases, and what it honestly cannot

`deleteCore()` updates the account row to `deleted`, so no `ON DELETE
CASCADE` ever fires. This slice erases, inside the same transaction, the
rows the API role can actually delete (migrations 083/161 grant DELETE):
inventory, saved outfits, equipped, active buffs, quest progress,
friendship and mascot progress — and scrubs the user-chosen Genesis name,
the one personal Genesis field its guard allows to change.

Everything else is left **exactly as it is**, deliberately. Nulling an
edition holder, rewriting DNA in place or severing a certificate would
falsify a registry, not erase personal data, and a nulled copy could look
claimable again. The blockers are schema, not code:

| Rows | Why the API cannot erase them today |
|---|---|
| Genesis instance, DNA, certificates (099) | No DELETE grant; identity guard freezes account/registry/bond; certificate guard permits only applying a signature. DNA seed is NOT NULL, so in-place scrubbing would have to invent a seed. |
| Care actions (115), Moliboo events (083) | SELECT, INSERT only. |
| Creator characters (112) | No DELETE grant; guard freezes creator; published work may be adopted by others, so erasure is also a product decision. |
| Adoptions, edition copies, accessory ownership, certificates (112) | No DELETE grant; RESTRICT foreign keys between them; `claimed_count` and numbered copies must never go backwards. |
| Transfers (112) | SELECT, INSERT only, plus a trigger rejecting UPDATE and DELETE; `to_account_id` is NOT NULL ON DELETE RESTRICT. |

Known interim inconsistency, stated plainly: a deleted account's inventory
grants are gone while its accessory-ownership and adoption rows remain,
pointing at the deleted account row. The account cannot sign in (sessions
and credentials are deleted in the same transaction), but this is retention
by schema accident, not a policy, until the migration below lands.

### The exact migration still needed (not in this slice)

No migration was taken here: the tip is fenced and a number cannot be claimed
unilaterally, and the decisions below are Andrei's, with counsel, not a
builder's. When it is authorised it needs, in one reviewed migration:

1. **An erasure path with a narrow privilege** — either targeted DELETE
   grants or, preferably, one `SECURITY DEFINER` erasure function with a
   pinned `search_path`, executable only by the API role, writing an audit
   row. Events and care actions are the easy part: straight deletion.
2. **A Genesis tombstone decision.** Erase DNA (seed included), care history
   and name; decide what, if anything, survives so a deleted companion can
   never be reborn or reissued — a non-personal hash tombstone and the
   registry id are the candidates, and whether the certificate and its
   immutable hash survive is a legal as much as a product question.
   Uniqueness must stay guaranteed after erasure, not merely probable.
3. **Marketplace anonymisation that keeps provenance true.** Transfers need
   a trigger exception usable only by the erasure path and a way to sever
   the account (nullable party or a single tombstone account) without
   changing what moved, when, or in what order; copies stay claimed and
   numbered, never reclaimable; adoptions and accessory ownership are
   deleted or severed on the same rule; certificates keep subject and hash,
   never a person.
4. **Creator work.** Drafts and rejected submissions delete; published work
   other people hold needs Andrei's rule (retain the work, sever the
   creator link, is the obvious candidate) before any grant is written.
5. **Reserved DIMON schema rows.** Migration 019 seeded `dimon.*` event
   schemas (transaction, block, validator, anchor) into the event registry
   and 018 allows a `dimon-anchor` delivery target; nothing emits them.
   Retiring or relabelling those rows is migration work, as is any change
   to the `DIMON` notification category.
6. **Backups.** Erasure in the live database is not erasure in backups; the
   retention window and restore-time re-erasure belong in the same decision.

Until then: no external hash, chain reference or published digest may be
attached to any of these rows, because that is what would make today's
accidental retention irreversible.

## Slice 2 — DIMON stub hygiene

- **Policy denies by default.** `evaluateDimon()` used to allow every
  non-transaction `dimon.*` action and any transaction marked
  `confirmation-confirmed`. Now every `dimon.*` action and every `dimon:`
  capability is denied with `DIMON_INACTIVE` and no obligation that could
  unlock it. There is no system behind the names, so there is nothing to
  confirm.
- **The public capability cannot lie.** `greenfieldDimon` is pinned false in
  config whatever `GREENFIELD_DIMON_ENABLED` says; the env name stays parsed
  so existing deployments do not fail validation.
- **One capability list.** `@modula/dimon-contracts` is canonical (nine
  reserved strings). The module-manifest package mirrored only five; it now
  mirrors all nine. It cannot import the list — the explicit build orders in
  `package.json` and `ops/docker` build the manifest package before
  dimon-contracts — so an API test pins the two lists equal instead.
  Reserved still means recognised and refused for third parties, never
  granted.
- **Wardrobe kind.** `wardrobe-cosmetic-edition-copy` joined the reserved
  asset kinds, named identically to the one kind the slice 5 canonical
  metadata document accepts, with a runtime list so tests can pin it. A
  bonded Personal, its DNA and certificate of origin, essentials, earned
  pieces, Awakening and Specialist unlocks still have no kind at all.
- **Comments tell the truth.** Reserved events and asset shapes now say
  plainly that no ledger or chain exists behind them, that Dimon formats are
  Dimon's own with no Ethereum/EVM assumption, and where the migration 019
  rows are documented. The CLI and MCP surfaces already said "DIMON is not
  active yet" and were left alone.
- **ADR-009 addendum** records Andrei's 2026-12-13 direction without
  activating anything.

Left alone on purpose: the `dimon_operation` step-up policy entry (a
stricter-than-default reservation, reachable by no route), the inactive
catalogue identity, and the seeded event schemas above.

## Gates

Draft only. Independent review verified live plus green CI are separate
gates before any merge decision; the erasure migration, any network
implementation, issuance, promotion, custody, trading, publishing and
deploy each need their own authorisation, plus counsel (UK MLR/FSMA, EU
MiCA), the Apple wearing-vs-unlocking answer, store payment rails, refunds,
lost keys, tax/reporting and an adults-only gate. AI review is never a
second human approver.
