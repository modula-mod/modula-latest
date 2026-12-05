# Community Notes — open data and open ranking

P15 ("Context" module), server side. Migration 141. X Community Notes
model, Modula way.

## What it is

Crowdsourced context on misleading posts. Anyone who can read a post
and meets the contributor bar can write a note on it (body 1–1000
characters, up to 5 `https` sources). Anyone meeting the bar can rate
a note `helpful` / `somewhat_helpful` / `not_helpful` — one rating per
person per note, changeable, never on your own note.

A note is **shown only when raters across viewpoints agree it is
helpful**. Majority rule is not enough: a note one viewpoint loves
and another hates never reaches readers, however many ratings it has.

## The ranking code (open, in-repo)

`services/greenfield-api/src/domains/community-notes/bridging.ts` —
the whole ranking algorithm, no closed scoring service, no hidden
weights. Pure functions, deterministic (same ratings always give the
same scores), unit-tested in
`services/greenfield-api/tests/community-notes-bridging.test.ts`.

The model is a one-factor matrix factorisation, in the spirit of X's
open-source bridging algorithm:

- Ratings are numbers: `helpful = 1`, `somewhat_helpful = 0.5`,
  `not_helpful = 0`.
- Predicted rating: `mu + b_u + b_i + f_u * g_i`, where `mu` is the
  global mean, `b_u` / `b_i` are rater / note intercepts, and `f_u` /
  `g_i` are the single latent "viewpoint" factor of a rater and the
  "polarising" loading of a note. Fit by gradient descent with L2
  regularisation; factors start at 0.1 (zero initialisation can never
  break symmetry — the gradient through the product term is zero).
- The **bridging score** of a note is its worst-pole prediction: the
  predicted rating from a rater at each end of the viewpoint spectrum
  (`f = -1` and `f = +1`), clamped to [0, 1], taking the minimum.
- Statuses: `needs_more_ratings` (fewer than 5 ratings, score null),
  `helpful` (bridging score >= 0.6), `not_helpful` (even the
  friendliest pole predicts <= 0.4). Anything else — including a note
  raters disagree about across viewpoints — stays
  `needs_more_ratings` and unshown.

Every rating write refits the model over all ratings and persists the
note's status, score and counts (advisory-locked per note). The fit is
global because a rater's viewpoint factor comes from everything they
rated, not just this note. At this scale that is exact and cheap; when
ratings grow past comfortable per-write refits, the fit moves to a
worker that recomputes affected notes in batch — the pure functions
do not change, only the caller.

## The open dataset

`GET /v1/community-notes/open-data` (public, `limit` default 100,
max 1000, `offset` for paging) returns every live note with its
bridging score, and every rating with the rater replaced by a one-way
pseudonym: `SHA-256("modula-community-notes-open-data-v1:<actorId>")`.
The response also carries the algorithm block (name
`modula-bridging-v1`, version, thresholds, source path), so anyone can
re-run `bridging.ts` over the dataset and reproduce the scores.

Honest limit: the hash is a **pseudonym, not an anonymisation proof**.
Actor ids are UUIDs and are never published, but a determined party
that already knows an actor id can compute its pseudonym. Ratings are
account-private in the database (only the rater sees their own rating
through the API); the open dataset is the deliberate, documented
exception, in the X model.

## Contributor bar (v1)

- The account must be **active** and at least **7 days old**
  (`MIN_ACCOUNT_AGE_DAYS` in
  `services/greenfield-api/src/domains/community-notes/service.ts`).
- `GET /v1/community-notes/eligibility` reports whether the caller
  can contribute and why not (`account-not-active`,
  `account-too-new`).

There is no separate enrolment table in v1. The bar is deliberately
small and documented so it can be tightened later (violations,
strikes, a contributor programme) without changing the API shape.
Decisions deliberately **not** made here: AI-written notes (X's AI
Note Writer API, Jul 2025) — a note is human-written in v1; and
appeals against a note's status — a note's author can delete it, and
raters can change their ratings, which recomputes the status.

## API

| Route | What |
|---|---|
| `POST /v1/posts/:postId/community-notes` | Write a note (201) |
| `GET /v1/posts/:postId/community-notes` | List notes for a post (`?status=` filter) |
| `GET /v1/posts/:postId/community-notes/display` | **The display data**: the single top helpful note, or null, plus summary counts |
| `GET /v1/community-notes/:noteId` | One note |
| `POST /v1/community-notes/:noteId/ratings` | Rate a note |
| `DELETE /v1/community-notes/:noteId/ratings` | Remove your rating |
| `DELETE /v1/community-notes/:noteId` | Delete your note (author only) |
| `GET /v1/community-notes/eligibility` | Can I contribute? |
| `GET /v1/community-notes/open-data` | The open dataset |

Notes are public and replicable; ratings are account-private and
non-replicable (atlas `R-community-notes` /
`R-community-note-ratings`). Events: `community-note.created`,
`community-note.rated`, `community-note.status-changed`,
`community-note.deleted`.

## What the app still needs (native, wave 2)

Note display under a post (from the display endpoint), the rating UI
(helpful / somewhat / not helpful + change/remove), the write-a-note
composer with sources, and the eligibility state (why a new account
cannot contribute yet). The server deliberately does not enrich the
post DTO with the note — the display endpoint is the contract.
