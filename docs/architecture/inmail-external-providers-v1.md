# In-Mail external providers v1 — device-direct design and gates

Status: **design plus a fail-closed server boundary. Nothing connects yet.**
No provider is operational, no account can be connected, no credential is
held anywhere, and no external mail is read, sent, copied, or indexed. The
custody model below is the privacy-first recommendation for v1; later phases
still need Andrei's confirmation before they are built.

What exists in code today (this slice):

- `services/greenfield-api/src/connectors/external-mail-policy.ts` — the v1
  custody constants, the exact least-privilege Gmail and Microsoft scope
  profiles, and the guard that refuses server-side mail adapters. Honest
  status: the registry guard is the only production consumer. The custody
  constants, named profiles, and exact scope-set assertion are uncalled
  policy for a later device slice, exercised by tests only; they enforce
  nothing at runtime today.
- Connector OAuth scopes are server-owned. The authorise input type has no
  scopes field, and the route loudly rejects scope-shaped client fields
  (see "Authorisation boundary").
- Google and Microsoft metadata stay `not-configured`, non-operational, no
  longer claim a trusted adapter that does not exist, and no longer
  advertise server email capabilities, draft actions, message sync, or a
  Gmail webhook. `adapterTrusted` is a static fail-closed false, not derived
  from the registry: registering a future reviewed adapter must deliberately
  update the metadata too.

Everything else in this document is the plan those constants encode, not a
claim that it is built.

## Custody: device-direct

External mail is the most sensitive data Modula could touch, so v1 keeps it
off GreenField entirely:

- Provider OAuth tokens and app passwords live only in the device keychain.
- The external mail cache and any search index live only on the device.
- GreenField holds **no external mail copy, no external-mail token vault,
  and no mail proxy**. The server never sees external subjects, bodies,
  attachments, or credentials.
- Sync is pull/delta from the device. There is **no guaranteed instant
  push** in v1, and the UI must never promise it. A later signal-only push
  (a content-free "something changed" wake-up, with the device then pulling
  directly from the provider) is a separate decision and gate, because even
  a signal reveals timing metadata and needs provider webhook or polling
  infrastructure.
- First-party Modula mail is a different system with a server copy. External
  mail must not be poured into those tables or that model: the two meet only
  in a local unified view (below).

Consequences to state honestly to the user: external mail is per-device
(a new phone connects and syncs again), search covers what the device has
synced, and background freshness is bounded by the operating system's
background limits.

## Providers and least privilege

One named profile per connection, exact scope set, no additions. A
read-only profile exists where the provider makes it meaningful, but it is
not a verification shortcut.

| Provider | Access | v1 scopes / auth | External gate |
| --- | --- | --- | --- |
| Gmail | Gmail API, delegated OAuth | Full: `https://www.googleapis.com/auth/gmail.modify` only. Read-only: `https://www.googleapis.com/auth/gmail.readonly` only | Google restricted-scope verification; CASA security assessment as Google requires |
| Microsoft (Outlook / Microsoft 365) | Microsoft Graph, delegated OAuth | Full: `offline_access`, `User.Read`, `Mail.ReadWrite`, `Mail.Send`. Read-only: `offline_access`, `User.Read`, `Mail.Read` | Entra app registration, publisher verification; some tenants require admin consent |
| iCloud Mail | IMAP/SMTP over TLS | Apple app-specific password, entered on device, keychain only | None beyond Apple's app-password rules |
| Generic | IMAP/SMTP over TLS | OAuth where the provider offers it, otherwise an app password; never plaintext, never a main password if an app password exists | Per-provider |
| JMAP | JMAP over HTTPS (RFC 8620 core, RFC 8621 mail) | Provider OAuth or app password | Per-provider |
| Yahoo | Approval-gated | Not offered until Yahoo approves the application | Yahoo application approval |

Rules that do not bend:

- **Gmail `gmail.modify` is the ceiling.** It reads, composes, and sends
  without immediate permanent deletion bypassing trash. The full-access
  `https://mail.google.com/` scope, Gmail settings scopes, and insert are
  never requested. Both `gmail.modify` and `gmail.readonly` are restricted
  scopes, so read-only does **not** avoid restricted-scope verification, and
  any CASA assessment Google requires is a launch gate, not paperwork to
  assume away because custody is on-device.
- **Microsoft delegated only.** Application (app-only) permissions, shared
  mailbox scopes, and `.All` scopes are never requested.
- **No escalation bundles.** Connecting mail never asks for calendar,
  contacts, storage, documents, or mailbox settings. If Modula wants those
  later, they are separate connections with their own consent.
- **No permanent delete.** Delete means the provider's trash/deleted items,
  with undo where the provider allows it. Gmail `gmail.modify` guarantees
  this at the scope ceiling; Microsoft `Mail.ReadWrite` does permit the
  Graph `permanentDelete` action, so for Microsoft this is a client
  behaviour rule the device slice must enforce and test, not something the
  scope guarantees.
- TLS always, certificate validation always, no user-overridable "accept
  this certificate" path in v1. Generic IMAP/SMTP means implicit TLS or
  STARTTLS with a hard failure if the upgrade is not offered.

Suggested sequence, each its own slice and gate: (1) device mail store,
keychain custody, and generic TLS IMAP/SMTP, which also covers iCloud with
an app-specific password; (2) Microsoft Graph delegated; (3) Gmail, started
early on paper because restricted-scope verification is the long pole, but
shipped only when verification clears; (4) JMAP; (5) Yahoo only after
approval.

Official references:

- Gmail scopes, including which are restricted:
  https://developers.google.com/workspace/gmail/api/auth/scopes
- Google OAuth scopes reference:
  https://developers.google.com/identity/protocols/oauth2/scopes
- Microsoft Graph permissions overview (delegated vs application):
  https://learn.microsoft.com/graph/permissions-overview
- iCloud Mail server settings and app-specific passwords:
  https://support.apple.com/en-la/102525
- IMAP is RFC 9051, SMTP RFC 5321 with submission RFC 6409, JMAP RFC 8620
  and RFC 8621.

## Authorisation boundary (implemented in this slice)

The existing connector foundation had a real flaw: if an adapter had been
registered, `POST /v1/connectors/:providerId/authorise` would have forwarded
client-supplied `body.scopes` into the adapter, letting any authenticated
client ask a provider for wider access than Modula ever reviewed. No adapter
was registered, so it was not exploitable, but the boundary was wrong.

Now:

- `ConnectorAuthorisationUrlInput` has no scopes field at all.
- An adapter declares its authorisation method, `capabilities`, and
  `oauthScopes` in reviewed server code. Registration is allowlist-based:
  capabilities must be known non-mail capabilities and OAuth scopes must be
  on a reviewed non-mail allowlist, so an unlisted scope cannot register
  however innocuous it looks and adding one is a reviewed policy change.
  Mailbox-shaped declarations (case- and delimiter-insensitive, including
  Microsoft `.default` static consent and Exchange/EWS access-as-user) are
  refused as mail; joined, wildcard, and percent-encoded scope strings are
  malformed, never parsed. Non-OAuth adapters (api-key, signed-webhook) and
  scopeless OAuth providers declare an explicitly empty scope set instead of
  inventing a fake scope. The validated declaration is registered as a
  frozen copy, so later mutation of the original cannot widen it.
- The route requires the adapter first (an unconfigured provider stays
  `CAPABILITY_DISABLED`), then rejects scope-shaped client fields
  (case- and separator-insensitive, nested and in arrays) with
  `VALIDATION_FAILED`, and only then creates OAuth state. Rejection, not
  silent ignoring: a client that believes it chose scopes must fail loudly.
  There is no route-level test yet (the registry has no injection point), so
  the ordering claim rests on code inspection plus helper and registry tests.
- The existing OAuth state service is reused, not duplicated: random hashed
  state, ten-minute TTL, PKCE S256, encrypted verifier, replay detection.

Honest limits: declaration validation is not a sandbox and cannot see what
adapter code actually does. Adapters are first-party reviewed code, and
review must check the authorisation URL is built from the declared scopes,
and that a scopeless or non-OAuth adapter really requests no mail access at
the provider. There is still no callback route; when one
is built it must reject granted scopes outside the declaration before
storing any credential, and the current account-only OAuth state needs
actor/identity binding before a connection can belong to an identity rather
than just an account.

## Device design for later slices

- **Per identity, per account.** Keychain items and the mail cache are keyed
  by Modula identity plus external account. Switching account or signing
  out purges or cryptographically locks the previous identity's external
  mail before the next identity's UI appears — no residue, matching the
  one-identity-per-device rule. Cache at rest uses platform data protection
  at minimum; the encryption choice is part of the device slice, not assumed
  here.
- **Unified inbox is a local view.** First-party mail and each external
  account keep their own stores and identifiers; the unified list merges
  them on device with a visible source label on every row. Actions always
  apply to the owning account, and a failure in one account never blocks or
  corrupts another.
- **Sync truth.** Delta where the provider offers it (Gmail history, Graph
  delta, IMAP CONDSTORE/QRESYNC where available, JMAP state), bounded
  initial sync, resumable, with per-account last-synced state shown in the
  UI. "Up to date" is claimed only after a completed sync.
- **Send-as.** Only identities the provider itself verifies for that account.
  No free-text From, no spoofing, and the sending account is explicit in the
  composer. Offline sends queue on device and are labelled unsent until the
  provider accepts them.
- **HTML and attachments.** Mail HTML is hostile input: sanitised, no
  scripts, no forms, remote images blocked by default with a per-message or
  per-sender opt-in (tracking pixels are the reason, and the UI says so).
  Links show their real destination. Attachments are not auto-opened, types
  are sniffed rather than trusted from the filename, sizes are bounded, and
  nothing is uploaded to GreenField for scanning in v1 — if scanning is ever
  wanted, that custody change is its own decision.
- **Disconnect and revoke.** Disconnect purges keychain items, cache, and
  index for that account on the device, and revokes the grant with the
  provider where the provider supports revocation. If revocation fails, the
  local purge still happens and the user is told how to revoke at the
  provider. App passwords cannot be revoked by Modula; the UI says to delete
  the app password at the provider.
- **Age gate recommendation.** Until Modula's minors policy is decided,
  external mail should fail closed for unknown-age and known-minor accounts
  rather than quietly offering an unmoderated external inbox. This is a
  recommendation awaiting Andrei's decision, not implemented here, and it
  needs a real age signal before it can be anything but a blanket block.
- **No fake UI.** A provider appears connectable only when its slice, its
  external gate, and on-device proof exist. Until then there is no connect
  button, no "coming soon" account row that looks real, and no dummy mail.

## What this slice deliberately does not do

No migration, no route or DTO shape change, no native code, no credentials,
no provider registration, no mail read or send, no production change. The
server got stricter and more honest; the mail client itself is later,
device-side work.
