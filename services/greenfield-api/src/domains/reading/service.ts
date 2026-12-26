import type {SocialPostDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {normaliseUrl} from '../link-previews/service.js'
import {PostRepository} from '../posts/repository.js'

/**
 * Finds 425 and 426, read-only over tables that already exist. No
 * migration, and no new recording of anybody's behaviour.
 *
 * 425 (link reader keeps the originating post): the server side is
 * provenance plus a fresh authorisation check. A client about to open a
 * link asks for the post's link context and gets back only links the
 * server itself extracted from that post's stored text -- never a URL
 * the client supplied -- together with the post hydrated for this
 * viewer (identity, saved/liked state, reply permission, counts), so a
 * context bar can show who shared the link and offer save/reply/back
 * without trusting a stale card. Missing, deleted, community-hidden or
 * removed, private, followers-only and blocked posts all answer the
 * same NOT_FOUND, so the endpoint never confirms a post the viewer
 * cannot read exists. It fetches nothing: no preview request, no
 * redirect following, no claim that a destination is safe or still
 * says what it said. Reading position and the web view itself are
 * client state. For an article the stored post text is the article's
 * plain body text, so a URL written out in the body is scanned; a
 * structured span link whose target is not written in the text is not,
 * and the response names the source as post-text.
 *
 * 426 (private History): one private hub over the two intentional
 * records modula already keeps -- post_saves and the canonical
 * greenfield_reactions 'like' rows the like route maintains. Own
 * identity only; there is no parameter naming anybody else. Watching
 * and Reading are reported unavailable, in the response, because
 * modula records no watching or reading progress and this slice
 * deliberately starts recording none: no implicit history, no
 * consented-events table, so there is also no Pause or Clear to offer
 * for records that do not exist. Per-item removal is the unsave and
 * unlike routes that already exist. Every item is re-authorised live
 * through PostRepository.getById, so a post since made private,
 * deleted, hidden, or by an identity the viewer blocked, was blocked
 * by, or muted, drops out instead of being resurrected from history.
 *
 * Amendment (Articles A-S5, migration 199, 2026-12-25): the 426 half of
 * the no-recording decision above was reversed for ARTICLE READING
 * PROGRESS ONLY, on Andrei's explicit instruction of 2026-12-25
 * (17:10 GMT, main chat). Signed-in readers' clients now report
 * per-article progress to greenfield_article_reading_progress, and
 * authors get aggregates over it (domains/posts/reading-progress.ts).
 * This History hub still does not list a Reading section — the
 * progress rows back resume and author stats, not a history list — so
 * the section stays unavailable here, with the reason below stating
 * exactly that. Watching progress is still recorded nowhere.
 */

export type HistorySection = 'saved' | 'liked' | 'watching' | 'reading'

const MAX_LINKS = 20

const SECTIONS = {
  saved: {available: true},
  liked: {available: true},
  watching: {available: false, reason: 'modula does not record watching progress'},
  reading: {available: false, reason: 'modula does not record reading history (article progress is kept per article, not as a history list)'},
} as const

type Cursor = {at: Date; id: string}
type Candidate = {entryId: string; postId: string; at: Date}

export class ReadingService {
  private readonly posts: PostRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
  }

  async linkContext(viewerActorId: string, postId: string) {
    const row = await this.db.selectFrom('posts')
      .select(['id', 'text', 'version', 'community_moderation_state'])
      .where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row || (row.community_moderation_state !== null && row.community_moderation_state !== 'visible')) {
      throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    }
    // Audience, blocks and community membership are decided by the same
    // post.read policy every other read uses, at request time -- a card
    // loaded before a block or an audience change buys nothing here.
    const post = await this.posts.getById(postId, viewerActorId)
    if (!post) throw Object.assign(new Error('Post not found'), {code: 'NOT_FOUND'})
    const {links, truncated} = extractPostLinks(row.text ?? '')
    return {
      post: await this.withoutHiddenQuote(post),
      links,
      truncated,
      provenance: {source: 'post-text' as const, postId: row.id, postVersion: row.version},
    }
  }

  async history(viewerActorId: string, section: HistorySection, limit: number, cursor: string | null) {
    if (section === 'watching' || section === 'reading') {
      if (cursor) throw Object.assign(new Error('This history section is unavailable'), {code: 'VALIDATION_FAILED'})
      return {section, available: false, reason: SECTIONS[section].reason, items: [], hasMore: false, nextCursor: null, sections: SECTIONS}
    }
    const excluded = await this.excludedActorIds(viewerActorId)
    const candidates = (at: Cursor | null, rowLimit: number) =>
      section === 'saved' ? this.savedCandidates(viewerActorId, excluded, at, rowLimit) : this.likedCandidates(viewerActorId, excluded, at, rowLimit)

    let batchCursor = decodeHistoryCursor(section, cursor)
    let frontier: Cursor | null = null
    let exhausted = false
    const visible: Array<{post: SocialPostDto; historyAt: string; at: Date; id: string}> = []
    // Same bound as profile replies/likes and the quotes list: at most 6
    // batches of 50 candidates, plus a one-row probe. Blocked and muted
    // authors and hidden or deleted posts are excluded in SQL, so they
    // cost no batches; policy-invisible posts (since made private or
    // followers-only) can still consume them, in which case a short or
    // empty page keeps hasMore true with a frontier cursor at the last
    // scanned row -- never a faked end of history. Clients must follow
    // that cursor even on a short or empty page.
    for (let batch = 0; batch < 6 && visible.length <= limit; batch += 1) {
      const rows = await candidates(batchCursor, 50)
      if (rows.length === 0) {
        exhausted = true
        break
      }
      batchCursor = {at: rows[rows.length - 1]!.at, id: rows[rows.length - 1]!.entryId}
      frontier = batchCursor
      for (const row of rows) {
        if (visible.length > limit) break
        const post = await this.posts.getById(row.postId, viewerActorId)
        if (!post) continue
        visible.push({post: await this.withoutHiddenQuote(post), historyAt: row.at.toISOString(), at: row.at, id: row.entryId})
      }
      if (rows.length < 50) {
        exhausted = true
        break
      }
    }
    const encode = (at: Cursor) => `${section}|${at.at.toISOString()}|${at.id}`
    if (visible.length > limit) {
      const page = visible.slice(0, limit)
      const last = page[page.length - 1]!
      return {
        section, available: true,
        items: page.map(({post, historyAt}) => ({post, historyAt})),
        hasMore: true, nextCursor: encode({at: last.at, id: last.id}), sections: SECTIONS,
      }
    }
    const remaining = !exhausted && frontier ? (await candidates(frontier, 1))[0] : undefined
    return {
      section, available: true,
      items: visible.map(({post, historyAt}) => ({post, historyAt})),
      hasMore: remaining !== undefined,
      nextCursor: remaining !== undefined && frontier ? encode(frontier) : null,
      sections: SECTIONS,
    }
  }

  private async savedCandidates(viewerActorId: string, excluded: string[], at: Cursor | null, rowLimit: number): Promise<Candidate[]> {
    let query = this.db.selectFrom('post_saves')
      .innerJoin('posts', 'posts.id', 'post_saves.post_id')
      .select(['post_saves.id as entry_id', 'post_saves.post_id as post_id', 'post_saves.created_at as at'])
      .where('post_saves.actor_id', '=', viewerActorId)
      .where('post_saves.deleted_at', 'is', null)
      .where('posts.deleted_at', 'is', null)
      .where(({eb, or}) => or([
        eb('posts.community_moderation_state', 'is', null),
        eb('posts.community_moderation_state', '=', 'visible'),
      ]))
      .orderBy('post_saves.created_at', 'desc')
      .orderBy('post_saves.id', 'desc')
      .limit(rowLimit)
    if (excluded.length > 0) query = query.where('posts.author_actor_id', 'not in', excluded)
    if (at) {
      query = query.where(({eb, or, and}) => or([
        eb('post_saves.created_at', '<', at.at),
        and([eb('post_saves.created_at', '=', at.at), eb('post_saves.id', '<', at.id)]),
      ]))
    }
    return (await query.execute()).map(row => ({entryId: row.entry_id, postId: row.post_id, at: row.at}))
  }

  private async likedCandidates(viewerActorId: string, excluded: string[], at: Cursor | null, rowLimit: number): Promise<Candidate[]> {
    let query = this.db.selectFrom('greenfield_reactions')
      .innerJoin('posts', 'posts.id', 'greenfield_reactions.post_id')
      .select(['greenfield_reactions.post_id as entry_id', 'greenfield_reactions.post_id as post_id', 'greenfield_reactions.created_at as at'])
      .where('greenfield_reactions.actor_id', '=', viewerActorId)
      .where('greenfield_reactions.reaction_type', '=', 'like')
      .where('posts.deleted_at', 'is', null)
      .where(({eb, or}) => or([
        eb('posts.community_moderation_state', 'is', null),
        eb('posts.community_moderation_state', '=', 'visible'),
      ]))
      .orderBy('greenfield_reactions.created_at', 'desc')
      .orderBy('greenfield_reactions.post_id', 'desc')
      .limit(rowLimit)
    if (excluded.length > 0) query = query.where('posts.author_actor_id', 'not in', excluded)
    if (at) {
      query = query.where(({eb, or, and}) => or([
        eb('greenfield_reactions.created_at', '<', at.at),
        and([eb('greenfield_reactions.created_at', '=', at.at), eb('greenfield_reactions.post_id', '<', at.id)]),
      ]))
    }
    return (await query.execute()).map(row => ({entryId: row.entry_id, postId: row.post_id, at: row.at}))
  }

  /**
   * Post hydration re-checks a quoted post against post.read but not
   * against community moderation, so a visible post can still carry a
   * hidden or removed quote. These two endpoints drop such a quote
   * rather than repeat that leak; the originating post itself is
   * already moderation-checked before it reaches here.
   */
  private async withoutHiddenQuote(post: SocialPostDto): Promise<SocialPostDto> {
    if (!post.quotedPost) return post
    const quoted = await this.db.selectFrom('posts')
      .select(['community_moderation_state'])
      .where('id', '=', post.quotedPost.id).where('deleted_at', 'is', null).executeTakeFirst()
    if (quoted && (quoted.community_moderation_state === null || quoted.community_moderation_state === 'visible')) return post
    return {...post, quotedPost: null}
  }

  /** Actors the viewer blocked, was blocked by, or muted — same set profile likes and the quotes list exclude. */
  private async excludedActorIds(viewerActorId: string): Promise<string[]> {
    const [blocks, mutes] = await Promise.all([
      this.db.selectFrom('blocks').select(['blocker_actor_id', 'blocked_actor_id']).where('deleted_at', 'is', null).where(({eb, or}) => or([eb('blocker_actor_id', '=', viewerActorId), eb('blocked_actor_id', '=', viewerActorId)])).execute(),
      this.db.selectFrom('mutes').select('muted_actor_id').where('muter_actor_id', '=', viewerActorId).where('deleted_at', 'is', null).execute(),
    ])
    return [...new Set([...blocks.map(row => row.blocker_actor_id === viewerActorId ? row.blocked_actor_id : row.blocker_actor_id), ...mutes.map(row => row.muted_actor_id)])]
  }
}

/**
 * Links as written in one post's text, in order, deduplicated. Only
 * explicit http and https URLs count -- a bare domain is prose, not a
 * link the author necessarily meant -- and each candidate must pass the
 * same normaliseUrl the link-preview path uses, so credentials in a
 * URL, non-standard ports, localhost and blocked addresses are left
 * out rather than handed to a web view. Sentence punctuation stuck to
 * the end of a URL is trimmed, a closing bracket only when the URL
 * opened fewer than it closes. The fragment is kept: it is part of where the
 * author pointed, and nothing here fetches it. At most MAX_LINKS are
 * returned, with truncated saying so instead of a silent cut.
 */
export function extractPostLinks(text: string): {links: Array<{url: string; domain: string}>; truncated: boolean} {
  const links: Array<{url: string; domain: string}> = []
  const seen = new Set<string>()
  let truncated = false
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const candidate = trimCandidateEnd(match[0])
    // normaliseUrl refuses anything over 2048 characters, so a longer
    // trimmed candidate is skipped without parsing it. Trimming first
    // matters: a valid link under a long bracket run is still returned.
    if (candidate.length > 2048) continue
    let url: URL
    try {
      const fragment = new URL(candidate).hash
      url = normaliseUrl(candidate)
      url.hash = fragment
    } catch {
      continue
    }
    const href = url.toString()
    if (seen.has(href)) continue
    seen.add(href)
    if (links.length >= MAX_LINKS) {
      truncated = true
      break
    }
    links.push({url: href, domain: url.hostname})
  }
  return {links, truncated}
}

/**
 * Sentence punctuation stuck to the end of a candidate, and a closing
 * bracket only while the candidate closes more of that kind than it
 * opened, removed in time linear in the candidate. An article's stored
 * text can be 100,000 characters and one whitespace-free candidate
 * nearly as long, so recounting brackets over the whole candidate per
 * trimmed character -- or slicing the string per character -- would be
 * quadratic synchronous CPU on an ordinary author's post. One count
 * per bracket kind is enough: trimming only ever removes punctuation
 * and closing brackets from the end, so the opening counts never
 * change and each closing count is decremented as its bracket goes.
 * The string is sliced once, at the end.
 */
function trimCandidateEnd(candidate: string): string {
  const openerFor = new Map<string, string>([[')', '('], [']', '['], ['}', '{']])
  const opens = new Map<string, number>()
  const closes = new Map<string, number>()
  for (const character of candidate) {
    if ('([{'.includes(character)) opens.set(character, (opens.get(character) ?? 0) + 1)
    else if (openerFor.has(character)) closes.set(character, (closes.get(character) ?? 0) + 1)
  }
  let end = candidate.length
  while (end > 0) {
    const last = candidate[end - 1]!
    const opener = openerFor.get(last)
    if ('.,;:!?'.includes(last)) end -= 1
    else if (opener !== undefined && (closes.get(last) ?? 0) > (opens.get(opener) ?? 0)) {
      closes.set(last, closes.get(last)! - 1)
      end -= 1
    } else break
  }
  return candidate.slice(0, end)
}

function decodeHistoryCursor(section: 'saved' | 'liked', cursor: string | null): Cursor | null {
  if (!cursor) return null
  const parts = cursor.split('|')
  const at = parts.length === 3 ? new Date(parts[1]!) : null
  // A cursor belongs to the section that issued it: replaying a saved
  // cursor against liked, or a malformed one, is a validation error,
  // never a silent restart from the top. A well-formed cursor for the
  // right section is accepted -- cursors are unsigned, and every query
  // is scoped to the session actor, so one can only reposition the
  // caller inside their own history.
  if (parts.length !== 3 || parts[0] !== section || !at || Number.isNaN(at.valueOf()) || !parts[2]) {
    throw Object.assign(new Error('Invalid history cursor'), {code: 'VALIDATION_FAILED'})
  }
  return {at, id: parts[2]}
}
