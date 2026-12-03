# Trending topics — live computation

Owner: worker `trending` pass (`services/greenfield-worker/src/trending/compute.ts`,
scheduled in `services/greenfield-worker/src/main.ts`). Migration `133`.

## What it replaced

The `trending_topics` rows were hand-written preview seeds (`preview-seed.ts`:
'Profile OS', 'Module SDK', 'Composer Tools', 'Board workflows', 'DIMON
previews') with invented post counts, served forever by the Discover feed
(`getDiscover`, `resolveDiscoverFeed`). No writer existed. The worker pass is
the first real writer; the first pass after deploy retires the seeds
(soft-delete) and replaces them with computed rows.

## How labels are derived

Labels come from **hashtags in real public posts** — the same extraction the
search indexers use (`extractHashtags`: `#` followed by 1–80 letters, digits,
`_` or `-`, lowercased, deduplicated per post). A topic's label is `#tag`.
There is no hashtag table and no extracted-terms list: the tag set is whatever
recent public posts actually contain. Private, followers-only and deleted
posts never contribute; a post counts once per tag.

## Scoring

Per hashtag, over public, non-deleted posts created in the last **7 days**:

```
score(tag) = SUM over posts p carrying the tag of
  decay(age of p) * (1 + engagement(p) + 1 * views(p))

decay(ageHours) = 0.5 ^ (ageHours / 24)          — 24-hour half-life
engagement(p)   = likes + reactions + 2*replies + 2*reposts
                + 2*quotes + 2*shares + saves
```

The like/reaction/reply/repost weights reuse the creator-insights top-post
weights verbatim. Shares are rows in `greenfield_post_shares`; saves are rows
in `post_saves`. The leading `1` means a fresh post with no engagement yet
still counts. The top **10** tags are kept, ordered by score, then post
count, then tag. `post_count` is the number of distinct posts in the window
carrying the tag — never a view count, never an estimate.

## Ranking honesty — the view-data hook

Modula records no post views today, so `views(p)` reads as zero and every
written row carries `rank_basis = 'engagement'`. The scorer already accepts a
`PostViewSource`; the scheduled pass wires `NO_VIEW_SOURCE` (zero views for
every post). **When foundation (a)'s post-view tracking deploys, the only
change is to pass its reader as the view source in `main.ts`** — no formula
change, no migration, no Discover change. The moment the source reports any
views, the pass writes `rank_basis = 'views'`: the ranking then leads with
raw view volume (TikTok-style) and the Discover payload (`score`,
`rankBasis` on each trending topic) says so. Until then, nothing may be
presented as a view ranking — the Studio Inspiration tab must label the
section by the `rankBasis` it receives.

## Cadence and safety

- Every **15 minutes** (`MODULA_WORKER_TRENDING_INTERVAL_MS`, default
  `TRENDING_REFRESH_INTERVAL_MS`), on its own non-overlapping timer, first
  run at worker start. A failed pass is logged and counted, never fatal.
- Writes are one transaction: upsert computed rows under stable ids
  (`topic-tag-<tag>`), soft-delete rows outside the computed top set.
- If the window holds no hashtagged posts at all, the pass writes nothing
  and leaves the existing rows alone, so a quiet week can never blank the
  Discover feed.
- The Discover contract is unchanged in shape: `GET /v1/discover` returns
  the same trending-topic objects (plus optional `score` / `rankBasis`),
  now ordered by computed score instead of raw post count.
