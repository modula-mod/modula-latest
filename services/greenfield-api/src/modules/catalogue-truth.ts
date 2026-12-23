import type {ModulaDb} from '../database/client.js'
import {moduleError} from './module-errors.js'

/**
 * Catalogue-truth rules shared by every public Product Hub read
 * (SERVER-CONTRACTS audit 2026-12-11, findings 1, 2 and 7):
 *
 * 1. A release is public only once it has been published. `superseded`
 *    stays public because it IS release history (the user-keeps-their-
 *    version doctrine needs older published versions listable), and a
 *    once-published release that is later quarantined or revoked stays
 *    readable too: hiding a revocation would be the opposite of truth,
 *    and clients check trust per immutable release. Draft, pendingReview
 *    and verified-but-unpublished releases — and quarantined/revoked ones
 *    that never published — never appear on a public versions read, and
 *    their manifests are never served to anonymous callers. Internal
 *    callers (install, update,
 *    version switch, trust) keep the unfiltered registry reads — the
 *    filter lives at the public boundary, not in the registry itself.
 * 2. Catalogue pagination is a real keyset cursor over the list's own
 *    sort key, never an offset the server ignores. The cursor is opaque,
 *    scoped to one list+sort, and an unparseable or cross-scope cursor is
 *    a client error, not a silent first page.
 * 3. There is ONE product rating. The bare rating table (038) and text
 *    reviews (113) are two ways for an account to state a rating, not two
 *    aggregates that can disagree on the same page: the canonical rating
 *    per account is their most recently updated signal, hidden reviews
 *    excluded.
 */

export const PUBLIC_RELEASE_STATES = ['published', 'superseded'] as const
/** Public only when they actually published first (published_at is set). */
export const ONCE_PUBLISHED_RELEASE_STATES = ['quarantined', 'revoked'] as const

export function isPublicRelease(release: {releaseState: string; publishedAt?: Date | string | null}): boolean {
  if ((PUBLIC_RELEASE_STATES as readonly string[]).includes(release.releaseState)) return true
  return (ONCE_PUBLISHED_RELEASE_STATES as readonly string[]).includes(release.releaseState)
    && release.publishedAt !== null && release.publishedAt !== undefined
}

/** Codepoint comparison: deterministic across locales, unlike localeCompare. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Page size: absent/garbage falls back to the default, the rest clamps to 1-100 as before. */
export function catalogueLimit(value: unknown, fallback = 50): number {
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(Math.floor(parsed), 100))
}

export type CatalogueCursor = {key: string; id: string}

export function encodeCatalogueCursor(scope: string, cursor: CatalogueCursor): string {
  return Buffer.from(JSON.stringify({v: 1, scope, key: cursor.key, id: cursor.id}), 'utf8').toString('base64url')
}

/**
 * Decodes a cursor for one scope. Returns null only when no cursor was
 * supplied; anything supplied but unusable throws INVALID_CURSOR so a
 * client can never mistake a rejected cursor for the first page.
 */
export function decodeCatalogueCursor(value: unknown, scope: string): CatalogueCursor | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 1024) throw moduleError('INVALID_CURSOR', 'cursor is invalid')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw moduleError('INVALID_CURSOR', 'cursor is invalid')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw moduleError('INVALID_CURSOR', 'cursor is invalid')
  const {v, scope: cursorScope, key, id} = parsed as Record<string, unknown>
  if (v !== 1 || cursorScope !== scope || typeof key !== 'string' || typeof id !== 'string' || !id) {
    throw moduleError('INVALID_CURSOR', 'cursor is invalid')
  }
  return {key, id}
}

/**
 * One keyset page of an already-sorted list. `compareToCursor` must order
 * an item against a cursor exactly as the list was sorted (negative =
 * item comes first); resuming keeps the items strictly after the cursor,
 * so the cursor item itself may have been deleted in between.
 */
export function cataloguePage<T>(
  sorted: T[],
  input: {
    scope: string
    limit: number
    cursor: CatalogueCursor | null
    cursorFor: (item: T) => CatalogueCursor
    compareToCursor: (item: T, cursor: CatalogueCursor) => number
  },
): {items: T[]; nextCursor: string | null} {
  const remaining = input.cursor ? sorted.filter(item => input.compareToCursor(item, input.cursor!) > 0) : sorted
  const items = remaining.slice(0, input.limit)
  const last = items.at(-1)
  return {
    items,
    nextCursor: remaining.length > input.limit && last ? encodeCatalogueCursor(input.scope, input.cursorFor(last)) : null,
  }
}

export type RatingSignal = {
  accountId: string
  rating: number
  updatedAt: Date | string
  source: 'rating' | 'review'
}

export type CanonicalProductRating = {
  average: number | null
  count: number
  updatedAt: string | null
  distribution: {1: number; 2: number; 3: number; 4: number; 5: number}
}

/**
 * One rating per account: the most recently updated signal wins, and a
 * review wins an exact tie (it is the more deliberate statement). An
 * account who rated 5 bare, then reviewed 2, counts once, as 2 — never
 * as two ratings, and never as 5 on the detail page and 2 under reviews.
 */
export function chooseRatingSignals(signals: RatingSignal[]): RatingSignal[] {
  const byAccount = new Map<string, {signal: RatingSignal; updatedAt: number}>()
  for (const signal of signals) {
    if (!Number.isInteger(signal.rating) || signal.rating < 1 || signal.rating > 5) continue
    const updatedAt = signal.updatedAt instanceof Date ? signal.updatedAt.getTime() : new Date(signal.updatedAt).getTime()
    if (!Number.isFinite(updatedAt)) continue
    const existing = byAccount.get(signal.accountId)
    if (!existing || updatedAt > existing.updatedAt
      || (updatedAt === existing.updatedAt && signal.source === 'review' && existing.signal.source !== 'review')) {
      byAccount.set(signal.accountId, {signal, updatedAt})
    }
  }
  return [...byAccount.values()].map(item => item.signal)
}

export function aggregateRatingSignals(signals: RatingSignal[]): CanonicalProductRating {
  const chosen = chooseRatingSignals(signals).map(signal => ({
    rating: signal.rating,
    updatedAt: signal.updatedAt instanceof Date ? signal.updatedAt.getTime() : new Date(signal.updatedAt).getTime(),
  }))
  const distribution = {1: 0, 2: 0, 3: 0, 4: 0, 5: 0}
  for (const item of chosen) distribution[item.rating as 1 | 2 | 3 | 4 | 5] += 1
  return {
    average: chosen.length ? Math.round((chosen.reduce((sum, item) => sum + item.rating, 0) / chosen.length) * 10) / 10 : null,
    count: chosen.length,
    updatedAt: chosen.length ? new Date(Math.max(...chosen.map(item => item.updatedAt))).toISOString() : null,
    distribution,
  }
}

/** The canonical rating for one product, from both signal tables. Hidden reviews never count. */
export async function canonicalProductRating(db: ModulaDb, moduleId: string): Promise<CanonicalProductRating> {
  const [ratings, reviews] = await Promise.all([
    db.selectFrom('greenfield_module_ratings')
      .select(['account_id', 'rating', 'updated_at'])
      .where('module_id', '=', moduleId)
      .execute(),
    db.selectFrom('greenfield_module_reviews')
      .select(['account_id', 'rating', 'updated_at'])
      .where('module_id', '=', moduleId)
      .where('hidden_at', 'is', null)
      .execute(),
  ])
  return aggregateRatingSignals([
    ...ratings.map(row => ({accountId: row.account_id, rating: row.rating, updatedAt: row.updated_at, source: 'rating' as const})),
    ...reviews.map(row => ({accountId: row.account_id, rating: row.rating, updatedAt: row.updated_at, source: 'review' as const})),
  ])
}

export type CatalogueRelease = {
  releaseState: string
  releaseChannel?: string | null
  publishedAt?: Date | string | null
}

/**
 * Which public release represents a product on its card and detail page,
 * lowest rank first: a live published release (stable channel preferred,
 * but a published beta/rc/dev before any history), then a once-published
 * quarantined release (its card is visible, so its detail must open), then
 * the rest of public history. Channel must never outrank liveness: a
 * quarantined or superseded stable release shadowing a live published beta
 * was the review blocker behind this rule.
 */
export function publicReleaseRank(release: CatalogueRelease): number {
  const state = release.releaseState === 'published' ? 0 : release.releaseState === 'quarantined' ? 1 : 2
  return state * 2 + (release.releaseChannel === 'stable' ? 0 : 1)
}

/**
 * The release a public detail serves, or undefined when nothing is public.
 * Gated on isPublicRelease first, so unpublished work — a never-published
 * quarantined release included — can neither show nor shadow. `releases`
 * must be newest-version-first; the sort is stable, so version order
 * decides only within one rank.
 */
export function selectPublicRelease<T extends CatalogueRelease>(releases: T[]): T | undefined {
  return releases.filter(release => isPublicRelease(release))
    .sort((left, right) => publicReleaseRank(left) - publicReleaseRank(right))[0]
}
