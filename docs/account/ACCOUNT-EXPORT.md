# Account data export (ACCOUNT-EXPORT-01)

One new read-only endpoint: `GET /v1/me/export`.

It returns the requesting account's own data as a structured JSON
document (`modula.account-export.v1`), generated on demand. The response
carries a `Content-Disposition: attachment` header so a client can save
it as `modula-export-<handle>-<YYYY-MM-DD>.json`.

## What is included

- **Account** — id, handle, status, timestamps, handle history, email
  identities, authentication-method summaries (type/state/strength,
  verified/last-used — no metadata), session metadata (no IP hash, no
  user-agent).
- **Profiles** — the account's actors and their profiles + profile links.
- **Posts & comments** — the account's own posts (with media/content
  references), its comments, likes, reactions, reposts, saves and
  mentions it received.
- **Social graph** — following, followers (with handles), follow
  requests, blocks and mutes the account made.
- **Messages** — conversations the account participates in, its
  membership rows, saved messages and pins, and **message metadata
  only** (ids, sender actor, kind, reply-to, timestamps). Bodies and
  subjects are never included.
- **Saved items** — saved searches, saved collections and their items.
- **Modules** — installed modules (module id, installed version,
  status, update policy, channel, locked version), installation
  settings `values` (no `secret_refs`), default providers.
- **Moliboo** — the account's Genesis instance, DNA descriptive fields
  (appearance, temperament, personality, aptitudes, lineage) and its
  certificates (no DNA seed, no certificate signature).
- **Preferences** — app preferences, notification and push-notification
  preferences, call settings, Kaizen settings, ATProto preferences.
- **Attachments, drafts, records** — attachment metadata (no storage
  keys), post drafts, repository metadata and record references (no
  record `data` payloads).
- **Commerce, support, security, backup** — creator-ledger entries,
  invoices, support cases, security events (type/severity/timestamps
  only), Nodus backup consent (no key salt) and snapshot metadata (no
  ciphertext, no nonces).

Every list is capped at 1000 items; `counts` gives the full row count
per section and `truncated` flags the capped ones.

## Scoping and safety

- Every query is scoped by the requesting account id (or that
  account's actor ids). Another account's data is never read, except
  the minimal metadata of conversations the account already
  participates in and the handles of actors it follows / is followed
  by.
- Read-only by construction: plain SELECTs only. Installed modules are
  read with a direct query instead of
  `InstallationService.listInstalled` (which runs an identity-migration
  write), and Genesis is read with a plain select, never
  `ensureGenesisForAccount`, so an export can never birth a companion.
- Auth: `social:read` capability, same as the `/v1/me/moliboo/*`
  reads. Unauthenticated requests are 401.
- **No migration.** All data comes from existing tables.

## Deliberately left out

- Any secret material: password hashes, tokens, signing keys, refresh
  tokens, device push tokens, passkey/TOTP/recovery secrets,
  challenge/verifier hashes, mailbox credentials.
- Message bodies/subjects, module installation `config` and
  `secret_refs`, module record `data` payloads, attachment storage
  keys, Nodus backup ciphertext/nonces and the backup key salt, the
  Moliboo DNA seed, certificate signatures, IP hashes, user-agents and
  free-form diagnostics/metadata blobs.
- No background job, no email delivery, no rate limit beyond the
  standard feed rate limit, no pagination (the 1000-item cap +
  truncation flags cover the first version; a cursor-based export is a
  follow-up if accounts grow past the cap).
- No native/iOS work (server only).

## Tests

`services/greenfield-api/tests/account-export.test.ts` — 5 tests:
owner export shape, cross-account scoping, 401 unauthenticated,
never-includes-secrets/bodies, empty-sections export.
