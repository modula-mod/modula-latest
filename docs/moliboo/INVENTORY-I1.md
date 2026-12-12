# Moliboo inventory I1 — real inventory and the Name Change Scroll (server)

Design: `MOLIBOO_INVENTORY_SCROLLS.md` sections 1, 2, 4, 6, 7, slice I1.
Server only; the Studio grid/detail/use moment is the native slice.

## What is real

- **One catalogue, extended.** Migration 186 (provisional — see collision
  note below) extends the 083 `greenfield_moliboo_items` definitions with a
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

## Migration collision (merge blocker, not hidden)

Live main tip was 185 when this was built, so I1 is numbered **186
provisional**. Unmerged Codex PR #426 also claims 186 and a local Mealmark
slice is provisionally 186 too. Whichever lands first keeps the number;
this PR must be renumbered (migration files, schema_version, CI tip and
the ledger test expectations) against live main at merge time. #426 was
not inspected or touched.

## Decisions for Andrei — configurable, not decided here

1. **Merge blockers before this gates anyone:** the free correction
   allowance (default: one; alternatives time-boxed or none) and
   confirmation that gating later renames pre-launch is acceptable — today
   rename is unlimited and free, so this removes that for existing accounts.
2. **Earn source.** No quest/milestone/achievement grants the scroll
   automatically in I1, because the source and cadence are Andrei's call
   and inventing one would be fake earning. Until he picks (design suggests
   e.g. one at a first milestone), the only grant path is an explicit admin
   grant plus the internal `grant()` the earned caller will use. Do not
   ship the gate without an earn source.
3. Undo grace length (default 10 minutes) and whether undo should refund
   the scroll (design says restore without a second scroll; I1 does not
   refund).
4. Safety rename is self-serve with no reason demanded, so it can in
   principle bypass a scroll. That is the design's "nobody is trapped with
   a name" rule taken seriously; if Andrei wants friction (rate limit,
   support review), it is a config/policy decision, never an item gate.
5. One name rule: server stays 1-80 characters, control characters refused,
   no profanity/impersonation list and no reserved names in I1. Recorded
   native 1-30 must align to the server or Andrei picks a new single rule.
6. Currency name/D12 and device-coin migration (I1 spends none); RNG none
   anywhere; trading D2/D3; teen D6; paid vs earned and prices later;
   Title Scroll/keepsakes; Nebbi mapping for Andrei's own Moliboo only
   after a read-only live check he approves.

## Fences honoured

No payments, no currency, no gacha/RNG, no destructive enhancement, no
stats/buffs/friendship XP, no bond/care/mood/verification/intelligence/
memory/permission effects, no signer or Codex work, no production writes.
PR and CI only.
