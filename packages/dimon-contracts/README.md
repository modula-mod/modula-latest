# @modula/dimon-contracts

Reserved capability and event identifiers for the future DIMON ownership layer on Greenfield.

## Status

**Inactive.** The Modula host must keep the product phrase:

> DIMON is not active yet

No balances, wallets, transfers, mining, staking, or blockchain dependencies are implemented here. Slices 5-6 (2026-12-13) added inactive preparation only: a versioned canonical wardrobe asset metadata document plus digest, and Dimon external adapter types (opaque Dimon-owned references; no Ethereum, EVM or other chain assumed) with no implementation anywhere in the repository (the only fake lives inside a test). Nothing is persisted, served, minted or promoted. See `docs/architecture/dimon-slices-5-6-external-asset-refs.md`.

## What this package is

- Opaque ID types (`DimonAccountId`, `DimonAssetId`, …)
- Capability strings (`dimon:account:read`, …)
- Reserved NFT / digital ownership types (`DimonAssetReservation`, not minted)
- Event envelope types (not emitted)
- Extension reservation id `modula.dimon.core`
- Canonical wardrobe asset metadata v1 and its digest (`asset-metadata.ts`, computed only)
- External asset adapter interface types (`external-asset-adapter.ts`, no implementation)

## What this package is not

- A wallet SDK
- A ledger implementation
- A marketplace settlement runtime
- A chain client, network implementation, or anything that can mint or transfer

Slices 1-2 (2026-12-13) added no capability either: the policy engine denies every `dimon.*` action and `dimon:` capability (`DIMON_INACTIVE`), `greenfieldDimon` is pinned false whatever the environment says, the manifest package mirrors all nine reserved capabilities with a test pinning the lists equal, and `wardrobe-cosmetic-edition-copy` joined the reserved asset kinds. See `docs/architecture/dimon-slices-1-2-export-deletion-and-stub-hygiene.md`.

See `docs/architecture/adr/ADR-009-dimon-on-greenfield.md` and `/settings/dimon` in the host.
