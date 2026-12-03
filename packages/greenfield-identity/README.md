# @modula/greenfield-identity — Portable identity (GF-D02-01)

Global principal + signed home-node delegation models for GreenField account
migration. Design + reference implementation + adversarial test vectors.
**No runtime identity cutover**: this package defines the model and proves it
against attack vectors. No API routes, no database, no migrations.

## The model in one paragraph

A portable principal (`gf-principal:<uuidv7>`) is a stable global identity,
distinct from the node-local account ID (UUIDv7, which may differ after
relocation). A home node asserts the binding between a principal, its local
account, and its verified contact addresses by issuing a **signed
delegation** — a short-lived (max 24h) Ed25519-signed authority pointer
carrying a monotonic **authority epoch**. Verifiers check shape, key purpose,
key state, signature, time window, epoch, contact bindings, and hash chain —
fail-closed, with a machine-readable reason for every rejection.

This is **not a DID**: there is no `did:` scheme, no DID document, no DID
resolver, and no external registry. Resolution is via signed home-node
delegation pointers. That is what reconciles the portable principal with
ADR-007 ("Do not introduce a custom DID method").

## What it answers

- **Handle question**: handles are node-scoped and may change on relocation
  (free → preserved; taken → choose a new handle, first-come-first-served;
  reserved → choose a new handle). The old handle becomes a redirect alias
  on the source node (proposed 90 days). Node qualification
  (`handle@node`) is a display form, not a claim. The @modula.digital email
  address is NOT a handle: it is principal-bound and guaranteed portable by
  the founder decision of 2026-12-03.
- **Key separation**: NODE_IDENTITY (discovery + key lifecycle records),
  IDENTITY_DELEGATION (delegations only), PUBLISHER_RELEASE (module signing),
  SETTLEMENT (DIMON, future). A key of the wrong purpose can never sign a
  delegation — purpose is checked before the signature.
- **Rotation vs revocation**: rotation is for hygiene (7-day verification
  grace for pre-rotation delegations); revocation is for compromise and is
  immediate and absolute.

## Build & test

```sh
pnpm install           # from the repo root (links this workspace package)
pnpm --filter @modula/greenfield-identity run build
pnpm --filter @modula/greenfield-identity run test
```

Tests are `node:test` files importing the built `dist/`. The vectors are
deterministic: test keys derive from fixed seeds (including the RFC 8032
TEST 1 vector for Ed25519 key derivation).

## Layout

- `src/principal.ts` — principal / node / account ID formats and validation
- `src/keys.ts` — key purposes, separation table, rotation/revocation records
- `src/delegation.ts` — delegation schema, signing, fail-closed verification
- `src/handles.ts` — handle rules and relocation resolution
- `src/contact-bindings.ts` — principal-bound email/phone bindings
- `src/vectors.ts` — adversarial vector catalogue (24 vectors)
- `src/crypto.ts` — Ed25519 + canonical-JSON signing primitives
- `DESIGN.md` — the full specification
- `test/identity-vectors.test.mjs` — the executable vectors

## Status

Design specification (GF-D02-01, mission §17 of
`docs/audits/GF-RECON-01/FIRST-20-MISSIONS.md`). Depends on: ADR-007,
V2 `greenfield.protocol.identity`, `packages/greenfield-protocol`
(canonical JSON + hashing). Follow-ups: D01 (protocol spec), D03 (signed
federation outbox), D04 (second node), D09/M1 (principal minting at
registration, key-directory publication).
