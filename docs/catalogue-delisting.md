# Catalogue delisting

Status: parked. Migration `187_catalogue_delisting` has a provisional
number and cannot merge while migrations above 186 are blocked by the
fenced signing tip test. That test is not touched, weakened or worked
around by this slice. Renumber in the post-186 queue before merge.

## Why a migration

Investigated on main `e4752309` (2026-12-13):

- `greenfield_extension_catalogue` (006, plus 010) has no visibility,
  archived or deleted field. `catalogue_status` is publication state,
  guarded by the publication-authority triggers — the API role is
  refused a change to `active`, so a delisted published row could not
  be honestly relisted through the API — it has no CHECK vocabulary,
  `manifest.state = 'planned'` overrides it on the registry read, and
  overwriting it destroys the prior status relisting must restore.
- `audit_events` is a log with UPDATE granted and no uniqueness;
  deriving visibility from its latest row is event-sourcing a log that
  was never designed to be state.
- `operational_controls` is an emergency kill-switch key/value store:
  no catalogue foreign key, no reason, no history.
- `greenfield_extension_lifecycle_events` is per-account installation
  history. Release quarantine cannot act on a placeholder with no
  release, and delisting is not quarantine.

So delisting is its own table, `greenfield_catalogue_delistings`: one
row per episode, active while `relisted_at IS NULL`, at most one active
episode per catalogue row by partial unique index, actor and reason and
time on both ends, no DELETE for the API role.

## Semantics

Delisting removes a product from discovery and blocks new installs.
It is not revocation or quarantine: existing installations, their
data, artifacts, updates, a person's own module records and private
publisher reads are untouched. The catalogue row is never modified,
so relisting restores exactly what was there.

Filtered surfaces:

- Registry listing and detail, public versions and version detail
  (`registry-service.ts`) — releases and placeholders alike, which
  the Product Hub and Gubic inherit because they build on the listing.
- Legacy `GET /v1/extensions/catalogue`, and legacy extension install.
- `GET /v1/extensions`, `GET /v1/extensions/:extensionId` and the
  browser-extension catalogue, through their one shared read.
- Public MPS product reads and registry relationships.
- Search page, totals and suggestions in SQL, so a stale active
  document disappears before any reindex; the worker module and
  module-release projectors tombstone it on reindex.
- New module installs, through install preview. An already-installed
  idempotent install return happens before the preview, so existing
  installations keep working.

Not filtered, deliberately: installed lists and runtime, artifacts and
descriptors for existing installations, updates, publisher and Forge
private reads, admin reads, module records.

## Operator use

Admin account only (`publishers.requireAdminAccount`, the same gate as
the other admin registry routes), reason mandatory:

- `POST /v1/admin/registry/catalogue/:catalogueId/delist` `{reason}`
- `POST /v1/admin/registry/catalogue/:catalogueId/relist` `{reason}`
- `GET /v1/admin/registry/catalogue/:catalogueId/delistings`

`:catalogueId` is a catalogue slug or extension id. A product with
releases but no catalogue row cannot be delisted by this slice; that
needs a catalogue row first, not a string in a denylist.

## Q7 apply list (not applied here)

The migration seeds no delisting. After merge, deploy gates and a
fresh backup, and only on the coordinator's word, delist exactly:

- `digital.modula.crm`
- `digital.modula.gaia-atlas`
- `digital.modula.tasks`

Do not delist `digital.modula.vault-notes` or the real published
`digital.modula.vault-notes.ai`, `.formatting` or `.voice` products.
Verify afterwards on the registry, the legacy catalogue and search,
and record the episode ids.

Fresh databases seed exactly as before: migration 009 is immutable and
untouched, verification scripts that name the placeholders still pass,
and delisting stays explicit operator state per environment rather
than a product id hard-coded into the catalogue code.
