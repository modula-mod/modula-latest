# Nodus — definition

**Status labels used on this page:** Historical intent · Current implementation · Future work
**Question:** What knowledge is available?

## Historical intent

Nodus is personal, organisational and local intelligence infrastructure: the
intelligence that lives with the person and their devices, rather than only in
a data centre. Local-first is a sovereignty position, not an optimisation —
knowledge can be available to a person without being available to everyone
else.

## Current implementation

Nodus is a separate existing system; this specification records its place in
the architecture and its verified server surfaces, and does not re-specify it.

- **Shared semantics** — `@modula/intelligence-core`: provider, privacy
  (`local-only | prefer-local | allow-remote`), routing and tool contracts.
  See [LOCAL_INTELLIGENCE.md](LOCAL_INTELLIGENCE.md).
- **Model releases** — server release registry and routes
  (`GET /v1/intelligence/nodus/releases`, `.../:version`, manifest and files;
  admin publish/rollback) in
  `services/greenfield-api/src/app/nodus-model-releases.ts`. Descriptors and
  hashes, governed release — not silent model swaps.
- **Encrypted backup** — opt-in, client-encrypted Nodus memory and
  conversation backup (`/v1/me/nodus/backup`, migration 108,
  `docs/nodus/BACKUP.md`). The server stores ciphertext only and has no
  decryption path.
- **Kaizen and Foundry** — the consent-gated improvement loop (migration 104)
  and Stage 0 provenance/gates (migration 135). See
  [../kaizen/LOOP.md](../kaizen/LOOP.md) and [../foundry/FOUNDRY.md](../foundry/FOUNDRY.md).
- **Device-local inference** is owned by the native app, outside this
  repository. Server code does not perform it and must not claim to.

## Future work

Organisational Nodus, richer local knowledge, and any bridge between local
intelligence and governed server missions. The bridge, when it comes, is
explicit capabilities and APIs — never fabricated server authority from a
device, and never silent upload from a `local-only` context.
