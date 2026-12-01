import type {SocialPostDto} from '@modula/api-contracts'

/**
 * Ranked (for-you) cursor with a frozen reference time.
 *
 * The pre-existing ranked cursor (`score|createdAt|id`) drifted: the score
 * in the cursor was computed by JS from `Date.now()` after the page-1
 * query, while the page-2 query recomputed scores in SQL with `now()`.
 * Between the two instants every young post's score decays, and a post
 * that stopped decaying (it crossed the 48h recency clamp) while the
 * boundary post was still decaying could score ABOVE the cursor on page 2
 * — and drop out of the pagination entirely (reproduced at route level
 * with limit=1: a post 14 ms older than the boundary disappeared).
 *
 * The v2 cursor freezes the reference time: page 1 captures `ref` and
 * stores it in the cursor; page 2+ score against that same instant, in
 * SQL and in JS alike, so the ranking is a pure function of (engagement,
 * createdAt) for the whole session. Inserts between pages are not in the
 * frozen snapshot (they rank above the cursor and are picked up by a
 * fresh pagination); deletes simply drop out. No post that was in the
 * snapshot can vanish or repeat because time moved.
 *
 * Legacy `score|createdAt|id` cursors still decode (ref = decode time —
 * exactly the old behaviour) so cursors minted before this change keep
 * paging. The 2-part `createdAt|id` form is the chronological cursor
 * that listHomeForYou already accepted as a fallback; it decodes as
 * `chrono` here so the repository can keep that branch.
 */
export type RankedCursorV2 = {
  v: 2
  score: number
  createdAt: string
  id: string
  ref: string
}

export type DecodedRankedCursor =
  | {kind: 'ranked'; score: number; createdAt: string; id: string; ref: Date}
  | {kind: 'chrono'; createdAt: string; id: string}

function invalidCursor(): Error {
  return Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
}

function isValidDate(value: string): boolean {
  return Number.isFinite(new Date(value).getTime())
}

export function encodeRankedCursor(args: {score: number; createdAt: string; id: string; ref: Date}): string {
  const payload: RankedCursorV2 = {
    v: 2,
    score: args.score,
    createdAt: args.createdAt,
    id: args.id,
    ref: args.ref.toISOString(),
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeRankedCursor(raw: string | null | undefined): DecodedRankedCursor | null {
  if (!raw) return null
  if (raw.includes('|')) {
    const parts = raw.split('|')
    if (parts.length === 2) {
      const [createdAt, id] = parts
      if (!createdAt || !id || !isValidDate(createdAt)) throw invalidCursor()
      return {kind: 'chrono', createdAt, id}
    }
    if (parts.length === 3) {
      const [scoreRaw, createdAt, id] = parts
      const score = Number(scoreRaw)
      if (!Number.isFinite(score) || !createdAt || !id || !isValidDate(createdAt)) throw invalidCursor()
      // Legacy pipe cursor: no frozen reference time was stored, so the
      // reference is the decode time — exactly the old behaviour.
      return {kind: 'ranked', score, createdAt, id, ref: new Date()}
    }
    throw invalidCursor()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw invalidCursor()
  }
  const cursor = parsed as Partial<RankedCursorV2>
  if (
    cursor?.v !== 2 ||
    typeof cursor.score !== 'number' ||
    !Number.isFinite(cursor.score) ||
    typeof cursor.createdAt !== 'string' ||
    !cursor.createdAt ||
    !isValidDate(cursor.createdAt) ||
    typeof cursor.id !== 'string' ||
    !cursor.id ||
    typeof cursor.ref !== 'string' ||
    !isValidDate(cursor.ref)
  ) {
    throw invalidCursor()
  }
  return {kind: 'ranked', score: cursor.score, createdAt: cursor.createdAt, id: cursor.id, ref: new Date(cursor.ref)}
}

/**
 * ranking-v1, exactly as the home feed route computes it using the DTO:
 * engagement + recency, deterministic, not personalised. `ref` is the
 * frozen reference time for the pagination session (defaults to now for
 * one-off scoring); the age term is measured against `ref`, never
 * against the wall clock at scoring time.
 */
export function rankingV1Score(post: SocialPostDto, ref: Date = new Date()): number {
  const ageHours = (ref.getTime() - new Date(post.createdAt).getTime()) / 3_600_000
  return (
    post.likeCount * 2 +
    post.replyCount * 3 +
    post.repostCount * 4 +
    (post.reactionCount ?? 0) * 2 +
    Math.max(0, 48 - ageHours)
  )
}
