# Module update feed

Per-account "what's new" for installed modules. **Migration:** `119_module_update_feed`.

## Model

Feed entries are **derived, not stored**. A feed entry is a published release
of a module the account has installed whose version is newer than the
installed version (semver; unparseable versions fall back to publish time).
The publish flow is untouched — no fan-out write happens when a release is
published, and the feed always reflects the current registry rows.

The only stored state is read state: one row per `(account_id, release_id)`
in `greenfield_module_update_feed_reads`. Marking an entry read is an
idempotent insert. Uninstalling a module, or a release leaving the
`published` state, simply stops producing the entry (its read row, if any,
is reaped by the foreign keys). Migration 119 is forward-only, like 107/108:
read markers are per-account user state that cannot be re-derived.

## Endpoints

All three require a Greenfield bearer session and are scoped to the
signed-in account; an account sees entries only for modules it has
installed (statuses `removed` / `uninstalled` / `notInstalled` excluded).

- `GET /v1/modules/updates/feed?limit=&cursor=&sort=` — paginated feed.
  `sort=unread` (default: unread first, then newest first) or `sort=newest`.
  `limit` defaults to 20, max 50. Response: `{items, nextCursor, hasMore,
  unreadCount}`. Each item carries `releaseId`, `moduleId`, `moduleName`,
  `version`, `previousVersion`, `releaseChannel`, `releaseNotes` (from the
  MPS ingestion manifest's `release.notes`, `[]` when absent),
  `publishedAt`, `read`, `readAt`.
- `POST /v1/modules/updates/feed/read` `{releaseId}` — marks one entry
  read. 404 when the release is not in the caller's feed. Idempotent: a
  second call returns the original `readAt`.
- `POST /v1/modules/updates/feed/read-all` — marks every currently unread
  entry read. Returns `{markedCount, unreadCount: 0}`.

## Relation to `GET /v1/modules/updates`

That endpoint answers "is an update available right now" (current vs
target release, compatibility, trust, permission review) and has no
history or read state. This feed answers "what changed since I last
looked", with one entry per newer published release and unread markers.

## Native UI that would follow (not built here)

A "What's new" / Updates inbox in the native app listing the feed (badge
with `unreadCount`), entry detail showing `releaseNotes`, and mark-read on
open plus a mark-all-read action. No new native capabilities are needed:
the endpoints are plain authenticated REST.
