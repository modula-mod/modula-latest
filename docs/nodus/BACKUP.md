# Nodus encrypted backup — server side

**Status:** implemented, PR open, unmerged (needs independent review + merge
decision). **Migration:** `108_nodus_encrypted_backup`.
**Design:** `~/workspace/server-extras/nodus-backup/DESIGN.md`
(full threat model, key model, native contract).

## What it is

An opt-in, encrypted off-device copy of a user's Nodus memory + conversation
history, so a lost phone does not wipe it and a second device can restore
it — while the server can never read a word of it.

- **Key model:** one data-encryption key (DEK) per account, derived **on the
  client** from the user's Modula password:
  `PBKDF2-HMAC-SHA256(password, key_salt, 600_000 iterations, 32 bytes)`.
  Per record: **AES-256-GCM**, fresh 96-bit nonce, AAD
  `modula-nodus-backup-v1:<accountId>:<kind>:<clientId>:<keyVersion>`.
  The server stores ciphertext only and has **no decryption path**.
- **Why password-derived, not device-only:** a device-only key dies with
  the phone, which defeats the "lost phone" scenario the backup exists for.
- **Why no server-held keys / escrow:** any server-held key would let the
  server — or anyone who compromises it — read Nodus content. There is no
  key-recovery flow. If the key is gone, the backup is unrecoverable,
  including by Modula. The opt-in UI must say so in plain words, and that
  the backup is protected by the account password (a weak password weakens
  it).
- **Opt-in is a separate, revocable consent row** (`key_salt`,
  `key_version`). No snapshot can exist without one. No default, no
  backfill. Opt-out deletes every snapshot + the consent in one
  transaction, with a metadata-only audit event (`nodus-backup.opted-out`).

## What is backed up — and what never is

| Local source | Backed up? |
|---|---|
| `memory.json` — confirmed items, `.normal` + active only, no pending suggestions | Yes, one snapshot, `kind=memory`, `clientId=memory` |
| `conversations.json` — one snapshot per conversation, excluding whole any conversation with sensitive/prohibited content | Yes, `kind=conversation`, `clientId=<conversation UUID>` |
| `knowledge.json`, `.nodusLearning`, model files | No, never |
| Session/refresh tokens, AppLock verifiers | No, never |

Filtering is enforced client-side before encryption. The server cannot
verify filtering (it cannot read the plaintext — that is the point).

## API — `/v1/me/nodus/backup` (capability `nodus:backup`)

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/me/nodus/backup` | Status + snapshot metadata only, never ciphertext |
| POST | `/v1/me/nodus/backup/opt-in` | `{keySalt, keyVersion: 1}`; 409 if already opted in |
| POST | `/v1/me/nodus/backup/opt-out` | Idempotent; `{optedIn: false, deletedSnapshots: n}` |
| PUT | `/v1/me/nodus/backup/snapshots/:kind/:clientId` | Upsert; optional `expectedVersion`, 409 with current metadata |
| GET | `/v1/me/nodus/backup/snapshots/:kind/:clientId` | Full snapshot incl. ciphertext + nonce (base64url) |
| DELETE | `/v1/me/nodus/backup/snapshots/:kind/:clientId` | `{deleted: true}`; 404 if absent |

Errors: `VALIDATION_FAILED` (400), `UNAUTHENTICATED` (401),
`FORBIDDEN` (403 — includes "not opted in"), `NOT_FOUND` (404),
`CONFLICT` (409). Limits: 1 MiB/snapshot, 10 MiB/account, 500 snapshots.

## Schema — migration 108

- `greenfield_nodus_backup_consents` (`account_id` PK → accounts,
  `key_salt` base64url-16-bytes, `key_version` ≥ 1).
- `greenfield_nodus_backup_snapshots` (`snapshot_id` UUID PK,
  `account_id` → consents, `kind`, `client_id`, `ciphertext` BYTEA 1 B–1 MiB,
  `nonce` BYTEA = 12, `key_version`, `ciphertext_sha256` hex-64,
  `byte_size`, `client_updated_at`, `version`; UNIQUE
  `(account_id, kind, client_id)`; `kind=conversation` ⟺ UUID clientId).
- Grants mirror migration 099, plus DELETE for `modula_api` (opt-out and
  per-snapshot delete need it). No sequences. `.down.sql` is forward-only
  (raises `42501`): downgrading would destroy users' only off-device copies.

## Native client contract (Mac work — not in this PR)

Settings → Nodus → Backup toggle, OFF by default, with the plain-words
privacy notice. PBKDF2-HMAC-SHA256 via CommonCrypto (600k) + AES-256-GCM
via CryptoKit with the §2.1 AAD; DEK in memory only. Client-side filtering
per the table above. Debounced PUT with `expectedVersion`; on 409,
download/decrypt/merge by `clientUpdatedAt`. DELETE on conversation
delete. Restore on sign-in (verify `ciphertextSha256`, never blindly
overwrite newer local content). Password change: re-encrypt + re-upload
all snapshots under `keyVersion + 1` with a fresh salt before the change
completes (or the "migrate backup" old-password step). **Key rotation has
no server endpoint in v1** — that shape belongs to the password-change
work. Full contract: DESIGN.md §8.

## Deliberately not in v1

No key-rotation endpoint, no server-side retention/expiry, no admin read
path (support cannot recover a backup), no dedicated rate limiter (inherits
the standard authenticated-write limits). The limits above are defaults,
not product decisions — adjust freely.
