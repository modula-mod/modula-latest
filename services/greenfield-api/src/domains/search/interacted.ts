import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {PostRepository} from '../posts/repository.js'

/**
 * Find 1002, the slice that exists today: re-find a post by searching
 * only what you actually touched.
 *
 * "Touched" is defined by rows the person themselves created, and
 * nothing else: a current reaction, a non-deleted comment of theirs,
 * or a current save. Feed impressions are not read, not counted and
 * not stored here; there is no opened-post history in this service,
 * and the response says opened is unavailable rather than quietly
 * treating an impression as an open. (A consented private history is
 * a separate held PR; when it lands, opened can join this scope
 * behind its own switch. Until then it does not exist here.)
 *
 * Because the source rows are the interactions themselves, there is
 * no second copy to pause or clear: un-reacting, unsaving or deleting
 * the comment removes the post from this scope on the next read. That
 * is stated in the response instead of a clear-history button that
 * would clear nothing.
 *
 * Privacy is read-time, per post, through the real read:
 * PostRepository.getById(postId, actor) applies the post.read policy
 * and author blocks exactly as opening the post does. A post flipped
 * private, deleted, or whose author now blocks the viewer leaves the
 * results however real the old reaction is, and no count announces
 * that it was ever a candidate. Candidates are scanned in batches
 * and invisible ones are simply not results, so a page is never short
 * because hidden posts ate its slots (up to a stated scan cap, after
 * which the cursor resumes where the scan stopped).
 *
 * Limits: text and author-handle substring matching only (not the
 * ranked search index, whose documents can be stale); community
 * posts are private-audience and the real post.read read refuses
 * them outside the community surface, so they do not appear here;
 * nothing here feeds recommendations.
 */

export const INTERACTION_KINDS = ['reacted', 'commented', 'saved'] as const
export type InteractionKind = typeof INTERACTION_KINDS[number]

const CANDIDATE_BATCH = 100
const MAX_BATCHES = 20

export function parseInteractionKinds(value: unknown): InteractionKind[] {
  if (value === undefined || value === null || value === '') return [...INTERACTION_KINDS]
  if (typeof value !== 'string') invalid('kinds must be a comma-separated list')
  const kinds = [...new Set(value.split(',').map(part => part.trim()).filter(Boolean))]
  if (kinds.length === 0 || kinds.some(kind => !(INTERACTION_KINDS as readonly string[]).includes(kind))) {
    invalid(`kinds must be chosen from ${INTERACTION_KINDS.join(', ')}`)
  }
  return kinds as InteractionKind[]
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function parseDate(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) invalid(`${field} must be an ISO date`)
  return new Date(value)
}

export type InteractedQuery = {
  q?: unknown
  kinds?: unknown
  authorHandle?: unknown
  createdAfter?: unknown
  createdBefore?: unknown
  limit: number
  cursor: string | null
}

type Candidate = {post_id: string; last_at: Date; kinds: string[]}

export class InteractedPostsService {
  private readonly posts: PostRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
  }

  async search(actorId: string, query: InteractedQuery) {
    const kinds = parseInteractionKinds(query.kinds)
    if (query.q !== undefined && query.q !== null && typeof query.q !== 'string') invalid('q must be text')
    const q = typeof query.q === 'string' ? query.q.trim() : ''
    if (q.length > 200) invalid('q must be at most 200 characters')
    if (query.authorHandle !== undefined && query.authorHandle !== null && typeof query.authorHandle !== 'string') invalid('authorHandle must be text')
    const authorHandle = typeof query.authorHandle === 'string' && query.authorHandle.trim()
      ? query.authorHandle.trim().replace(/^@/, '').toLowerCase()
      : null
    const after = parseDate(query.createdAfter, 'createdAfter')
    const before = parseDate(query.createdBefore, 'createdBefore')
    if (after && before && after >= before) invalid('createdAfter must be before createdBefore')

    let cursor: {at: Date; postId: string} | null = null
    if (query.cursor) {
      const parts = query.cursor.split('|')
      if (parts.length !== 2 || !parts[1] || Number.isNaN(Date.parse(parts[0]!))) invalid('Invalid cursor')
      cursor = {at: new Date(parts[0]!), postId: parts[1]!}
    }

    const pattern = q ? `%${q.replace(/[\\%_]/g, ch => `\\${ch}`)}%` : null
    const visible: Array<{candidate: Candidate; post: NonNullable<Awaited<ReturnType<PostRepository['getById']>>>}> = []
    let scannedTo: {at: Date; postId: string} | null = null
    let exhausted = false

    for (let batch = 0; batch < MAX_BATCHES && visible.length <= query.limit; batch += 1) {
      const rows = await this.candidates(actorId, {
        kinds, pattern, authorHandle, after, before,
        cursor: scannedTo ?? cursor,
      })
      if (rows.length === 0) { exhausted = true; break }
      for (const candidate of rows) {
        scannedTo = {at: new Date(candidate.last_at), postId: candidate.post_id}
        // The real read, with its policy and block checks. An
        // invisible candidate is not a result and not a count.
        const post = await this.posts.getById(candidate.post_id, actorId)
        if (post) visible.push({candidate, post})
        if (visible.length > query.limit) break
      }
      if (rows.length < CANDIDATE_BATCH && visible.length <= query.limit) exhausted = true
    }

    const page = visible.slice(0, query.limit)
    const last = page[page.length - 1]
    // More visible than the page: resume after the last one shown.
    // Scan cap reached with candidates unscanned: resume after the
    // last one scanned, so nothing is skipped or repeated.
    const nextCursor = visible.length > query.limit && last
      ? `${new Date(last.candidate.last_at).toISOString()}|${last.candidate.post_id}`
      : !exhausted && scannedTo
        ? `${scannedTo.at.toISOString()}|${scannedTo.postId}`
        : null

    return {
      items: page.map(({candidate, post}) => ({
        post,
        interactions: INTERACTION_KINDS.filter(kind => candidate.kinds.includes(kind)),
        lastInteractedAt: new Date(candidate.last_at).toISOString(),
      })),
      nextCursor,
      hasMore: nextCursor !== null,
      scope: {
        included: kinds,
        // No opened-post history exists in this service and feed
        // impressions are never treated as opens.
        unavailable: ['opened'],
        removal: 'Un-reacting, unsaving or deleting your comment removes a post from this scope; there is no separate history copy to clear.',
      },
    }
  }

  private async candidates(actorId: string, input: {
    kinds: InteractionKind[]
    pattern: string | null
    authorHandle: string | null
    after: Date | null
    before: Date | null
    cursor: {at: Date; postId: string} | null
  }): Promise<Candidate[]> {
    const reacted = input.kinds.includes('reacted')
    const commented = input.kinds.includes('commented')
    const saved = input.kinds.includes('saved')
    const result = await sql<Candidate>`
      WITH interactions AS (
        SELECT post_id, 'reacted'::text AS kind, updated_at AS at
          FROM greenfield_reactions WHERE actor_id = ${actorId} AND ${reacted}
        UNION ALL
        SELECT post_id, 'commented'::text, created_at
          FROM greenfield_comments
          WHERE author_actor_id = ${actorId} AND deleted_at IS NULL AND ${commented}
        UNION ALL
        SELECT post_id, 'saved'::text, updated_at
          FROM post_saves WHERE actor_id = ${actorId} AND deleted_at IS NULL AND ${saved}
      ), grouped AS (
        SELECT post_id, max(at) AS last_at, array_agg(DISTINCT kind) AS kinds
        FROM interactions GROUP BY post_id
      )
      SELECT g.post_id, g.last_at, g.kinds
      FROM grouped g
      JOIN posts p ON p.id = g.post_id AND p.deleted_at IS NULL
      LEFT JOIN profiles pr ON pr.actor_id = p.author_actor_id AND pr.deleted_at IS NULL
      WHERE (${input.pattern}::text IS NULL
             OR COALESCE(p.text, '') ILIKE ${input.pattern} ESCAPE '\\'
             OR COALESCE(pr.handle, '') ILIKE ${input.pattern} ESCAPE '\\')
        AND (${input.authorHandle}::text IS NULL OR lower(pr.handle) = ${input.authorHandle})
        AND (${input.after}::timestamptz IS NULL OR p.created_at >= ${input.after})
        AND (${input.before}::timestamptz IS NULL OR p.created_at < ${input.before})
        AND (${input.cursor?.at ?? null}::timestamptz IS NULL
             OR (g.last_at, g.post_id) < (${input.cursor?.at ?? null}::timestamptz, ${input.cursor?.postId ?? null}::text))
      ORDER BY g.last_at DESC, g.post_id DESC
      LIMIT ${CANDIDATE_BATCH}`.execute(this.db)
    return result.rows
  }
}
