# Moliboo inventory I1 — real inventory and the Name Change Scroll (server)

Design: `MOLIBOO_INVENTORY_SCROLLS.md` sections 1, 2, 4, 6, 7, slice I1.
Server only; the Studio grid/detail/use moment is the native slice.

## What is real

- **One catalogue, extended.** Migration 187 extends the 083 `greenfield_moliboo_items` definitions with a
  closed server-side `effect_kind` enum (`name_change` only in I1),
  stackable/bound/description/definition version. A scroll is exactly an
  item with an effect; wardrobe and characters can never carry one, and the
  wardrobe catalogue query excludes scrolls.
- **Holdings.** Stacks (account, item, bound, quantity >= 0) and instances
  (provenance, enhancement level for the deterministic I4 ladder, nothing
  changes it in I1). Grants carry source + source reference + an idempotency
  key per source event; `purchase` is not a grant source. The consumption
  ledger is append-only (undo appends a row; names are never copied into
  it). Entitlements exist as table + read + export; I1's only effect is an
  act, not an unlock, so nothing writes one yet.
- **Not a fourth truth, stated plainly.** 083/084 wardrobe ownership stays
  the wardrobe authority until I2 and is surfaced in the inventory read as
  a labelled `legacyWardrobe` section. Grants here accept scroll definitions
  only, so no second wardrobe truth can be created. The client-trusted
  mascot-progress blob (161, including device coins) and marketplace
  accessory ownership (112) are never read as inventory authority.
- **Naming.** Born unnamed (Genesis, regression-tested: no Nebbi/Pip/form
  default). First naming free and stays free until used (companion state,
  never an item; a scroll use is refused while unnamed). Configured free
  correction(s) next (default one; a scroll is also refused while one
  remains, so nobody spends what is free). Later renames take a Name Change
  Scroll through its own use route — the plain name route never spends one
  silently. Names are never unique.
- **Scroll use** is one transaction under a per-account advisory lock with
  row locks: replay check, server definition, decrement or instance
  consumption, the name, private history, append-only ledger — or nothing.
  Idempotent per key, with the key bound to a request hash (same key,
  different name = conflict). Undo grace (default 10 minutes) restores the
  previous name without a second scroll and without a refund, exactly once,
  refused plainly when the window passed or the name moved on.
- **Safety rename** (`POST /v1/me/moliboo/name/safety-rename`) is always
  free, never item-gated, consumes no allowance, demands and stores no
  reason, and purges earlier private name history in the same transaction.
- **Untouched, asserted in tests:** DNA, certificate (every column), bond,
  registry id, memory. The only Genesis column any I1 path writes is the
  user-chosen name. Name history is owner-private, never in certificate
  verification. Export includes stacks, instances, grants, ledger,
  entitlements and name history (never the DNA seed); every table cascades
  on account deletion, including the append-only ones.

Routes: `GET /v1/me/moliboo/inventory`, `GET .../inventory/ledger`,
`GET /v1/me/moliboo/name-history`,
`POST /v1/me/moliboo/inventory/items/:itemId/use`,
`POST /v1/me/moliboo/inventory/ledger/:ledgerId/undo`,
`POST /v1/me/moliboo/name/safety-rename`,
`POST /v1/admin/moliboo/inventory/grants` (admin:ops, source fixed
server-side). `POST /v1/me/moliboo/genesis/name` now goes through the
allowance service and returns the same companion shape.

## Earn source (Andrei, 2026-12-12 22:38 — "Accept all recommendations", decision 4)

First naming free forever, one free correction, then a Name Change Scroll
at the first milestone and each anniversary/seasonal quest; safety rename
always free. Implemented from real server signals only:

- **First milestone** = the earliest completed achievement quest in
  `greenfield_moliboo_quest_progress` (`completed_at` set by the game
  service from counted server events). Daily, weekly and collection
  progress are not milestones; a second achievement is not a second
  first milestone; nothing client-declared counts.
- **Each Genesis anniversary** = one scroll per full year since the
  immutable `born_at` (UTC; 29 February births celebrate on 28 February
  in non-leap years). A returning account receives every missed year,
  once each.
- **Seasonal quest: parked, not faked.** The quest substrate has no
  seasonal kind (daily/weekly/achievement/collection), so there is no
  real seasonal completion to grant from. The inventory read says so
  plainly (`seasonalQuest: parked_no_seasonal_quest_substrate`); when
  seasonal quests exist they grant through the same idempotent path.

Settlement is idempotent by deterministic grant key per source event and
runs inside the inventory read and before a scroll use, so an earned
scroll is reachable without a separate claim step. Bound, quantity one,
earned only: no purchase source, no gift/trading source, no transfer
route, no currency or coins (decision 16), no RNG (decision 17), and the
same free item for teens as for adults (decision 39). Note for the wider
programme, outside I1: the pre-existing weekly quest still carries a
disclosed `surprise_item` pool reward — decision 17 (no RNG anywhere)
needs its own slice to retire that; I1 neither uses nor extends it.

Migration number: 187, renumbered against live main `cbfe870c` (186 was
taken by others' merged work; that content was not read or edited here).
Suites main deliberately caps at 185 keep main's version untouched.

## Decisions still configurable

1. Undo grace length (default 10 minutes) and whether undo should refund
   the scroll (I1 does not refund).
2. Safety rename is self-serve with no reason demanded, so it can in
   principle bypass a scroll. That is the design's "nobody is trapped
   with a name" rule taken seriously; any friction is policy, never an
   item gate.
3. One name rule: server stays 1-80 characters, control characters
   refused, no profanity/impersonation list and no reserved names in I1.
   Recorded native 1-30 must align to the server or Andrei picks a new
   single rule.
4. Ledger read is capped at 200 with no cursor yet (review note, fine for
   I1); Title Scroll/keepsakes later; Nebbi mapping only after the
   approved read-only live check.

## Fences honoured

No payments, no currency or coins, no trading, no gacha/RNG, no destructive enhancement, no
stats/buffs/friendship XP, no bond/care/mood/verification/intelligence/
memory/permission effects, no signer or Codex work, no production writes.
PR and CI only.
