# Finds 585, 587, 589 — what is real, what is blocked

Assessed 2026-12-15 against `main` at `63e239bbc9f14e0178e7f031f6773dc1eea42614`.
No open PR touched these areas. Migration tip on main is the fenced
`187_founder_signing_approval`, with several provisional 188s queued, so
nothing here adds a migration.

Summary: **585 blocked, 587 blocked, 589 one real non-money slice built**
(the versioned deal-sheet state machine in
`services/greenfield-api/src/forge/creator-collection-deal.ts`). No
payments, charges, payouts, spending, provider setup, signing, publishing
or production work anywhere in this.

## 585 — Separate spending ceiling for usage charges: BLOCKED

What exists, and is real:

- Idempotent usage events with hard quota enforcement.
  `GreenfieldEntitlementService.recordUsage`
  (`services/greenfield-api/src/entitlements/service.ts`) scopes usage to a
  service assertion (account, product, installation), deduplicates on
  `(producer_service_id, idempotency_key)`, refuses a reused key with a
  different payload hash, and throws inside the transaction when a quota
  counter passes its limit — so the over-limit event rolls back.
- An AI monthly *estimated-spend* budget (`src/ai/quota-service.ts`,
  `src/ai/account-preferences.ts`, find 185's area). Its own comment is the
  honest limit: it is a spend-so-far gate, because the cost of the upcoming
  call is unknowable before it runs, and cost accrues post-call from pricing
  metadata. It can overshoot by one call. That is a budget guard for
  Modula's own provider cost, not a ceiling on what a person is charged.

What does not exist, and is the whole feature:

- No metered offer. Offer kinds (migration 049) are FREE, ONE_TIME,
  SUBSCRIPTION, FREEMIUM, TRIAL, BUNDLE, ENTERPRISE, PRIVATE, and
  `commercial_terms` is unvalidated JSONB. There is no fixed price, unit
  price, price version, ceiling, billing period or payer anywhere.
- No connected payment provider. The Stripe implementation exists but
  reports `configured=false` without keys, the domain answers
  CAPABILITY_DISABLED ("No payment provider is connected to Modula yet"),
  and its header states no live charge has ever been attempted. The
  provider interface has payment intents, tier subscriptions and payouts —
  no metered billing, usage records, invoices, tax or refunds.
- No pre-authorisation or reservation, which a hard ceiling needs: usage
  is recorded *after* the work, so a cap checked at record time either
  refuses to record work already done (the module ate the cost) or is
  decorative. A real ceiling reserves worst-case cost before execution and
  settles actuals after, per capability, with the payer's explicit
  permission for that price version and ceiling version.
- Undecided: app-store rules for metered digital goods, VAT/tax treatment,
  refunds and disputes, who bears manufactured-usage fraud, and whether
  the recurring line and usage line are one subscription or two.

Building a "ceiling" field or evaluator now would be exactly the
decorative cap the find forbids: nothing charges, so nothing can be
stopped from exceeding. Unblock order: (1) Andrei's decisions on provider,
tax and app-store posture; (2) versioned metered price + payer consent;
(3) reserve/settle enforcement wired into the execution paths that record
usage today; (4) invoicing, refunds, dispute handling; (5) only then the
activation screen showing fixed price, unit price and maximum usage spend.

## 587 — Household library by owned copies, child purchase requests: BLOCKED

What exists:

- Teen safety with parental links (`src/domains/teen-safety/`, migration
  157): a parent links, the teen accepts, the parent sees time spent,
  follows and reports — never DM content, message text or counts. Age
  groups derive from date of birth, policy is config, fail-closed default.
  This is a safety link between two accounts, not a household: no roles
  beyond parent/teen, no shared ownership, no consent to share purchases.
- A per-account Gubic library and play sessions (`src/gubic/play-service.ts`).

Why the library cannot be counted by copies today:

- The library is not ownership. `upsertLibraryItem` adds any *published*
  game to any account, and `startSession` requires only a published game —
  no entitlement check, no copy, no licence. Sessions close a stale session
  for the same account and game; there is no cross-account concurrency to
  limit because there is nothing scarce to count.
- Entitlements are per account or organisation, one product each, granted
  from FREE/TRIAL/ADMIN or a verified external receipt. There is no copy
  count, no shareability or eligibility flag, no opt-out, no lending, and
  no paid game has a real purchase path (provider unconnected, as above;
  Gubic capabilities report `purchase: {enabled: false}`).
- Child purchase requests need a cart, prices, an authorised-adult payment
  step and entitlement-to-recipient delivery — all money — plus decisions
  this code cannot make: minimum ages and child law per country, what a
  parent may see without coercive monitoring, household abuse limits
  (size, churn, geography), refund and chargeback ownership, and what
  happens to shared saves when someone leaves. Minors fail closed: with no
  policy, the only honest implementation is none.

A "household shelf" over today's library would label games yours/shared
that nobody owns. Unblock order: (1) paid games with real entitlements and
copy counts; (2) Andrei's household and minors policy; (3) household roles
and consent, eligibility and opt-outs; (4) concurrent-session enforcement
against copies in `startSession`; (5) child cart requests last, behind the
payment gates.

## 589 — Multi-creator bundles locked at first approval: TERMS SLICE BUILT

Existing code: `BUNDLE` is an offer-kind label with unvalidated JSONB
terms; saved collections (`src/domains/collections/`) are one person's
saved posts. No deal sheet, participant approval or cut anywhere.

Built here, pure and tested, no migration, no routes:
`src/forge/creator-collection-deal.ts`

- Host drafts versioned terms: items (product, owner, cut in basis points
  summing to exactly 10,000), proposed price and currency, approval
  deadline, start and end, and an optional pre-disclosed pruning rule
  *inside* the terms, so it is inside the digest every approver saw.
- SHA-256 digest over collection, host, version, previous digest and
  canonical terms. Approvals name the version and digest they saw; a stale
  one is refused, never applied to current terms. Only product owners
  approve; the deadline is hard; repeating your own approval is a no-op.
- First approval locks (DRAFT to LOCKED); revision closes. Any material
  change supersedes: new version, new digest, zero approvals. Identical
  terms are refused, so a new version cannot launder approvals.
- Withdrawal — including after approving — finishes the version.
  Cancellation is terminal. APPROVED means every owner approved these
  terms and nothing more.
- Pruning only under the disclosed rule, only after the deadline, only a
  small pending minority (capped at a fifth of the cuts), producing a new
  version with renormalised cuts (largest remainder, deterministic) and
  zero approvals — because pruning changes products and cuts, it needs
  re-approval like every material change.
- Every transition re-verifies the sheet: non-canonical terms, a digest
  that does not match, an approval for other terms or by a non-owner, or a
  status that lies about its approvals are all refused outright.

Deliberately not built: persistence and routes (a migration would collide
with the fenced tip and queued 188s), product-ownership verification
(the persistence layer must do it in its transaction — this module cannot
know who owns a product, and says so), deferred claims, and everything
that moves money or grants anything: selling, multi-recipient payouts,
tax, refunds across recipients, bundle entitlements, install-items-
individually, publishing and signing. Those stay behind their real gates.
Spam control (who may invite whom, rate limits) belongs to the routes
layer when it exists.
