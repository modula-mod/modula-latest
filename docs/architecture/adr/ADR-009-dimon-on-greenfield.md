# ADR-009 — DIMON on Greenfield

## Status

Accepted (Phase 6R) — **prepare only**

## Context

DIMON is planned as Modula’s first-party economic system. It must not be bolted onto profile fields, AT Protocol repositories, or a blockchain. Greenfield already (or will) provide stable account IDs, capability namespaces, event integrity, and extension manifests — the correct foundation.

## Decision

1. **DIMON will be a first-party Greenfield economic protocol and service.**
2. DIMON uses Greenfield accounts, capabilities, events, extension manifests, and repository integrity infrastructure.
3. **DIMON balances and transactions will not be stored as ordinary profile fields.**
4. DIMON will use a **dedicated ledger and security boundary** (separate from social record collections).
5. Phase 6R **must not implement** issuance, transfers, wallets, mining, staking, exchange, settlement, or smart contracts.
6. Phase 6R **must prepare**:
   - stable account IDs
   - event integrity / checkpoints
   - extension capability namespaces
   - future economic-account binding
   - future ledger service boundary

Placeholder contracts live in `@modula/dimon-contracts` (identifiers and capability names only).

## Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Store balances on profile records | Wrong trust boundary; pollutes social/profile schemas |
| Implement fake currency now | Creates irreversible product debt and abuse surface |
| Blockchain / tokens / mining | Forbidden; PostgreSQL remains authoritative (ADR-006) |
| Put economic data on AT Protocol | Public bridge must never own private economic state |

## Consequences

- No DIMON UI, balances, or transfers in Phase 6R.
- Capability strings such as `dimon:account:read` are reserved for future grants.
- Greenfield checkpoints and event hashes may later support DIMON evidence — they are not a blockchain.
- Economic plugins (when built) follow ADR-008 trust/install rules as first-party plugins.

## Migration / sequencing

1. PART 1 — reserve `@modula/dimon-contracts`.
2. Later — ledger service, binding table from `greenfield_accounts` to `DimonAccountId`, audited transactions.
3. Bridges never become the source of truth for DIMON state.

## Addendum — 2026-12-13, Andrei's direction (still prepare only)

Recorded so this ADR is revisited in the open, never silently contradicted.
Nothing in this addendum activates, issues, mints, lists or promotes
anything, and every "must not implement" line above still holds in
GreenField today.

1. **DIMON is intended to become Modula's own cryptocurrency**, and wardrobe
   editions are intended to link to actual NFTs. That supersedes the
   Phase 6R alternative table's "blockchain / tokens / mining: forbidden"
   as a statement of direction only. PostgreSQL remains GreenField's
   authoritative database (ADR-006): the in-app registry decides what the
   app shows and wears, and any future chain record is a provenance mirror
   that must fail closed on disagreement, never the app database.
2. **Dimon is its own blockchain, in its own repository** ("Dimon
   Blockchain"). Nothing to do with Ethereum or any other chain: no EVM
   dependence, no reused addresses, formats or identity. Forking a
   foundation is acceptable; inheriting another chain's identity is not.
   No chain code lives in GreenField, and the inactive adapter types in
   `@modula/dimon-contracts` name no network.
3. **Preparation is seams, not simulation.** Stable identifiers, a truthful
   registry, canonical metadata, export/deletion coverage and deny-by-
   default policy are valuable even if DIMON never ships. No fake
   currencies, balances, wallets, transfers, mining, staking or blockchain
   may be presented as functioning, in code, UI, seeds or copy.
4. **Absolute lines survive any future chain.** A bonded Personal Moliboo
   is never sold, transferred, minted or referenced by an asset row; DNA,
   certificates of origin, essentials, earned pieces, Awakening and
   Specialist unlocks are never assets; no RNG or blind anything; nothing
   buys bond, care, intelligence, memory, permissions, verification or
   reach; no floor-price or portfolio casino UI; minors never touch a
   wallet, trading or earnings marketing.
5. **Issuance is a regulated decision, not a feature.** Counsel first (UK
   promotions, MLR and the FSMA window; EU MiCA), the Apple
   wearing-vs-unlocking answer in writing, store payment rails, custody
   (Modula does not hold other people's keys by default), refunds against
   irreversible transfers, lost keys, tax and reporting. Each of issuance,
   promotion, sale, custody, trading and any network implementation needs
   its own explicit authorisation.

Sequencing as prepared: slices 1–2 (export/deletion, stub hygiene) and 5–6
(canonical metadata, inactive adapter) are documented in
`docs/architecture/dimon-slices-1-2-export-deletion-and-stub-hygiene.md` and
`docs/architecture/dimon-slices-5-6-external-asset-refs.md`. Registry
schema for cosmetic edition copies, art integrity and a ledger boundary
design remain future, separately authorised work; a dedicated ledger and
security boundary (decision 4 above) still applies to anything that ever
holds value.
