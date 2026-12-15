# Governed Record Media v1 — server slice

2026-12-15. The proving module is **StoryLoom**, Andrei's actual app. The
contract stays generic: there is no StoryLoom special case anywhere in the
host, the validator or the server, and any records module can declare it.

Style follows `function.invoke` v1 exactly: a nested versioned object,
exhaustive keys, one diagnostic code (`MPS-FRONTEND-MEDIA-001`), fail
closed, no defaults invented by either side. **A package never names a
URL, host, path, asset id or code. It names a binding, a role and bounded
presentation. The server supplies ids; the host builds every request from
its configured origin.**

## Capabilities

`media.recordImage@1` (a bound poster/image) and `media.playback@1`
(video). Neither is inert UI: both read record data, so declaration is
compatibility, never permission. Every list, detail, binding and byte
request still checks the existing server grants
`records:module.<id>.<collection>:read` and
`media:module.<id>.<collection>:read` (write grants for attach/detach).
V1 resolves the caller's own records only, matching current list/get;
shared-record playback is not claimed.

## Node shape

Existing `image` and `media` types only, keys exactly `type`,
`capability`, `recordMedia`, plus `fallback` only — and always — when the
capability is optional.

```json
{"type":"image","capability":"media.recordImage@1",
 "recordMedia":{"contractVersion":"1","binding":"stories","role":"poster",
                "variant":"preview","aspect":"portrait","altField":"title"}}

{"type":"media","capability":"media.playback@1",
 "recordMedia":{"contractVersion":"1","binding":"chapter","role":"video",
                "posterRole":"poster","presentation":"inline",
                "autoplay":"never","loop":false,"miniPlayer":true,
                "pictureInPicture":true,"progress":"account",
                "titleField":"title"}}
```

- `binding` is a `record.query` or `record.detail` binding declared once
  in the same view; record type comes from it, never restated.
- `role`/`posterRole`: `^[a-z][a-z0-9-]{0,31}$`, and every role must be
  covered by that binding's `query.mediaRoles`.
- `variant` is `thumbnail|preview` (never an original); `aspect` is
  `portrait|landscape|square|natural` (the host owns ratios and crop);
  `altField`/`titleField` are one top-level record field.
- `presentation` is `inline|fullscreen`; `autoplay` is `never|muted`,
  muted only inline; `loop`, `miniPlayer`, `pictureInPicture` are
  booleans; `progress` is `none|device|account`.
- At most one `media.playback@1` node per view, states included, and never
  inside a repeating record template (`recordList`, `list`, `recordRow`):
  one declaration there would render a feed of players. Poster images in
  rows are the intended case. Grid repetition is audited in the native
  parity slice — a grid is also a plain layout container, so the server
  does not guess.
- In any artifact declaring either capability, an `image`/`media` node is
  exactly the `recordMedia` contract or, for images only, exactly a
  verified package resource (`type` and `resource`, the resource declared
  in the artifact). A plain node is not innocent — the legacy host fetches
  record `url`/`imageUrl`/`coverUrl`/`thumbnailUrl`/`previewUrl` fields
  the node never names — so `url`, any `valuePath`, a label-only or plain
  node, and a resource `media` node are all rejected. Artifacts that
  declare no governed media
  capability are unchanged: a broader URL cut-off first needs an inventory
  of published/installed use, a migration path, and Andrei's explicit
  compatibility decision.

## Query extension

A binding `query` may declare `mediaRoles` (1–4 unique roles, query and
detail), `sort` (one top-level field), `direction` (`asc|desc`), `limit`
(1–100), `filters` (at most 6, bounded scalar equality or
`{"routeParam":"storyId"}` naming a parameter of a declared route) and
`continueWatching: true` (below). In the validator, legacy queries keep
their exact old rules — the 1–100 `limit` bound applies only when the
governed extension is declared, since `limit` is a legacy field. The
server re-checks every field against the collection definition on each
request:

- A declared `number` sortable orders numerically (episode 2 before 10);
  a missing or non-number legacy value sorts as NULL, never a cast error.
- Equality is typed from the definition: number, boolean, canonical
  date/dateTime and text families, failing closed on a wrong-type value.
  Array and json fields have no equality; membership is `contains.`.
- One single `recordReference` filter, matched on module, type and id
  together: `reference.<field>=<JSON {"moduleId","recordType","recordId"}>`.
  A bare `filter.<field>="<recordId>"` is accepted only when the
  definition names `referenceCollection`, in which case module and type
  come from the definition, never from the caller. An array field never
  matches a single-reference filter.

HTTP: `GET /v1/modules/:moduleId/records/:collection?mediaRoles=poster,video`
and the same parameter on the detail route. No roles requested means no
join — but that is not "no behaviour change", and this document should
not claim it: typed numeric sort and typed equality above apply to every
record list, governed or not, so a tags/json equality filter or a
non-canonical date filter now returns 400 where text comparison
previously returned a result set. That fail-closed direction is the
contract; existing callers are covered only to the extent CI exercises
them.

## Media DTO

Ids only — no URL, no filename, no storage key:

```json
{"bindingId":"…","assetId":"…","role":"video","order":0,"kind":"video",
 "contentType":"video/mp4","size":123,"width":1080,"height":1920,
 "durationSeconds":94.5,"hasThumbnail":true,"hasPreview":true,
 "caption":"…"}
```

`kind`, dimensions, duration and derivative presence come from the
attachment row the server probed, never from bind input. A binding whose
asset is missing or no longer ready is not joined, so the host renders its
honest unavailable state instead of another asset. Probe or derivative
absence stays visible as `null` / `false`; nothing is invented. The
legacy `record.media` binding response keeps its current fields and gains
these canonical fields additively.

Bytes are unchanged: the existing `GET /v1/attachments/:id/content`,
`/thumbnail` and `/preview` routes, with authorisation before stat and
full byte ranges. 20 MiB image / 100 MiB video, no transcoding, no HLS,
no chunked upload in v1; codec playability is not guaranteed by a probe.

## Attach v1

```json
{"id":"attachVideo","family":"media.attach","label":"Add video",
 "recordType":"chapter",
 "mediaAttach":{"contractVersion":"1","role":"video","accept":"video",
                "cardinality":"one","source":"photosOrFiles"}}
```

`accept` is `image|video|audio|file`, `cardinality` is `one|many`,
`source` is `files|photos|photosOrFiles` (the photo library only for
image or video). Legacy `media.attach` without `mediaAttach` stays
attachment-only, unchanged.

The host bind request for a governed attach adds `accept`, and
`replaceRole: true` only for `cardinality:"one"`, after the new asset is
ready and, when a same-role binding exists, a host-owned replacement
confirmation:

```json
{"assetId":"…","role":"video","accept":"video","replaceRole":true}
```

Server side: a governed role is required, the probed asset kind must
match `accept` (`file` is pdf/document only, never the opaque blob kind)
or 400, `mediaType` input is ignored, and `replaceRole` removes the old
same-role bindings and binds the new asset in one transaction, auditing
the replaced binding and asset ids. The old asset is never deleted and
its `attached_at` is never cleared; a failed bind leaves the old binding
untouched; re-binding the asset that already holds the role is idempotent.
A governed non-replacing bind is idempotent only when the role already
matches: an asset already bound under another role is an explicit 409
conflict, never a silent success carrying the wrong binding (which the
`mediaRoles` join would never see). Legacy binds stay idempotent per
asset, unchanged.

## The progress gate — deliberately not built here

Account progress needs a host-owned table keyed
account+module+collection+record+asset, and **no migration number is safe
today**: main ends at 187 (the fenced tip), 188 is provisional on #493
principals and several other open PRs, and 189 on another. Inventing a
number, or stuffing viewer progress into an existing preferences JSONB
that settings surfaces can read, would both be worse than waiting.

So in this slice: the contract shape accepts `progress:"account"` and a
`continueWatching` query declaration, the DTO has no `progress` field,
there is no progress endpoint, and a `continueWatching` request is refused
with `CAPABILITY_UNAVAILABLE` rather than answered with an unscoped list
a host would label as continue watching. `progress:"device"` and `"none"`
need no server state. The follow-up slice, once a migration number is
actually free, adds the table, `PUT …/media/:bindingId/progress` bounded
by the probed duration, the DTO field additively, the continue query, and
the viewer-data rules: clearable by the viewer, purged on uninstall and
account deletion, never another account's data, no view counts, no
analytics.

## Not in v1

Public discovery, social counts and backing. Generic records are
owner-only and `visibility:'public'` grants nothing in list/get/attachment
authorisation; a Published Record Projection is its own design and named
go, and this slice adds no cross-account access path at all.
