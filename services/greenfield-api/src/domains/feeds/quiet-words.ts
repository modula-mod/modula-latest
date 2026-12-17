import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {SocialPostDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {HASHTAG_PATTERN} from '../discovery/hashtag-utils.js'

/**
 * Find 149 — private Quiet words: timed muted words with scope and an
 * expired (Finished) state.
 *
 * Storage needs no migration: rules live under one reserved key in the
 * existing per-account app-preferences JSONB, keyed by identity (actor)
 * id, so two identities on one account never share rules. The settings-v2
 * preference patch preserves this reserved key (see settings-v2/service).
 *
 * Enforcement is real, and deliberately bounded. Active rules are read on
 * every post-feed resolve — the legacy home feed (GET /v1/feed/home) and
 * the following / modules / for-you / custom feed items — through the
 * feed service's filter-aware collect, so a hidden post never shortens a
 * page or fakes an end-of-feed. Search, notifications, discover, video
 * and direct post opens are NOT filtered yet; the API says so in every
 * list response instead of implying a cover that does not exist. A
 * member's own posts are never hidden from themselves.
 *
 * Matching is whole-word, Unicode case-insensitive, NFC-normalised, with
 * no stemming: "spoiler" does not match "spoilers" or "unspoilered", and
 * Romanian diacritics are not folded (s and ș stay different letters) —
 * predictable beats clever here, and the member can add the other form.
 * `text-and-tags` also covers the word inside a hashtag (#spoiler), while
 * `tags-only` matches only the exact #tag token, the same token shape the
 * discovery hashtag code uses. Quoted-post text counts, so a spoiler
 * cannot ride in through a quote.
 */

export const QUIET_WORDS_PREFERENCE_KEY = 'quietWordsV1'
export const MAX_QUIET_WORDS_PER_IDENTITY = 200
export const MAX_QUIET_TERM_LENGTH = 80

export type QuietWordScope = 'text-and-tags' | 'tags-only'
export type QuietWordDuration = 'forever' | '24h' | '7d' | '30d'

const DURATION_MS: Record<Exclude<QuietWordDuration, 'forever'>, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '30d': 30 * 24 * 3_600_000,
}

export const QUIET_WORDS_ENFORCEMENT = {
  homeFeed: true,
  postFeedItems: true,
  customFeeds: true,
  search: false,
  notifications: false,
  discover: false,
  video: false,
  directOpen: false,
  ownPostsHidden: false,
} as const

type StoredRule = {
  id: string
  term: string
  scope: QuietWordScope
  excludeFollowed: boolean
  duration: QuietWordDuration
  createdAt: string
  updatedAt: string
  expiresAt: string | null
}

export type QuietWordDto = StoredRule & {state: 'active' | 'finished'}

export type QuietWordsFeedContext = {
  viewerActorId: string
  rules: Array<{rule: StoredRule; pattern: RegExp}>
  followedActorIds: Set<string>
}

function invalid(message: string): Error {
  return moduleError('VALIDATION_FAILED', message)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Validates and normalises one term for its scope. Display case is kept. */
export function normalizeQuietTerm(raw: unknown, scope: QuietWordScope): string {
  if (typeof raw !== 'string') throw invalid('term must be a string')
  const collapsed = raw.normalize('NFC').trim().replace(/\s+/g, ' ')
  if (scope === 'tags-only') {
    const tag = collapsed.startsWith('#') ? collapsed.slice(1) : collapsed
    if (!HASHTAG_PATTERN.test(tag)) {
      throw invalid('a tags-only term must be 1..80 letters, numbers, underscores or hyphens, with or without #')
    }
    return tag
  }
  if (collapsed.includes('#')) {
    throw invalid('leave # out of a text term: the plain word already covers its hashtag, or use tags-only')
  }
  if (/[\p{Cc}\p{Cf}]/u.test(collapsed)) throw invalid('term must not contain control characters')
  if ([...collapsed].length < 1 || [...collapsed].length > MAX_QUIET_TERM_LENGTH) {
    throw invalid(`term must be 1..${MAX_QUIET_TERM_LENGTH} characters`)
  }
  if (!/^[\p{L}\p{N}]/u.test(collapsed) || !/[\p{L}\p{N}]$/u.test(collapsed)) {
    throw invalid('term must start and end with a letter or number')
  }
  return collapsed
}

export function quietRulePattern(rule: Pick<StoredRule, 'term' | 'scope'>): RegExp {
  if (rule.scope === 'tags-only') {
    // Same token shape as discovery hashtags: start or whitespace, #tag,
    // then no further tag character — #photo never matches #photography.
    return new RegExp(`(^|\\s)#${escapeRegExp(rule.term)}(?![\\p{L}\\p{N}_-])`, 'iu')
  }
  const phrase = rule.term.split(' ').map(escapeRegExp).join('\\s+')
  return new RegExp(`(?<![\\p{L}\\p{N}_])${phrase}(?![\\p{L}\\p{N}_])`, 'iu')
}

export function quietRuleMatchesText(rule: Pick<StoredRule, 'term' | 'scope'>, text: string | null | undefined): boolean {
  if (!text) return false
  return quietRulePattern(rule).test(text.normalize('NFC'))
}

/** True when an active rule hides this post from this viewer. */
export function postIsQuieted(post: SocialPostDto, context: QuietWordsFeedContext): boolean {
  if (post.author.actorId === context.viewerActorId) return false
  const texts = [post.text, post.quotedPost?.text].filter((text): text is string => Boolean(text))
  if (texts.length === 0) return false
  return context.rules.some(({rule, pattern}) => {
    if (rule.excludeFollowed && context.followedActorIds.has(post.author.actorId)) return false
    return texts.some(text => pattern.test(text.normalize('NFC')))
  })
}

function isScope(value: unknown): value is QuietWordScope {
  return value === 'text-and-tags' || value === 'tags-only'
}

function isDuration(value: unknown): value is QuietWordDuration {
  return value === 'forever' || value === '24h' || value === '7d' || value === '30d'
}

function parseStoredRules(value: unknown): StoredRule[] {
  if (!Array.isArray(value)) return []
  const rules: StoredRule[] = []
  for (const raw of value.slice(0, MAX_QUIET_WORDS_PER_IDENTITY)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const row = raw as Record<string, unknown>
    if (
      typeof row.id !== 'string' || !row.id ||
      typeof row.term !== 'string' || !row.term ||
      !isScope(row.scope) || !isDuration(row.duration) ||
      typeof row.excludeFollowed !== 'boolean' ||
      typeof row.createdAt !== 'string' || Number.isNaN(Date.parse(row.createdAt)) ||
      typeof row.updatedAt !== 'string' || Number.isNaN(Date.parse(row.updatedAt)) ||
      !(row.expiresAt === null || (typeof row.expiresAt === 'string' && !Number.isNaN(Date.parse(row.expiresAt))))
    ) continue
    // A stored term that no longer validates is dropped, never compiled
    // into a feed pattern and never allowed to crash a feed resolve.
    try {
      normalizeQuietTerm(row.term, row.scope)
    } catch {
      continue
    }
    rules.push({
      id: row.id,
      term: row.term,
      scope: row.scope,
      excludeFollowed: row.excludeFollowed,
      duration: row.duration,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.expiresAt as string | null,
    })
  }
  return rules
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function expiresAtFor(duration: QuietWordDuration, now: Date): string | null {
  return duration === 'forever' ? null : new Date(now.getTime() + DURATION_MS[duration]).toISOString()
}

function strictBody(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Body must be an object')
  const row = body as Record<string, unknown>
  const unknown = Object.keys(row).find(key => !allowed.includes(key))
  if (unknown) throw invalid(`Unknown field ${unknown.slice(0, 60)}`)
  return row
}

export class QuietWordsService {
  constructor(
    private readonly db: ModulaDb,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private dto(rule: StoredRule): QuietWordDto {
    const finished = rule.expiresAt !== null && Date.parse(rule.expiresAt) <= this.now().getTime()
    return {...rule, state: finished ? 'finished' : 'active'}
  }

  private async assertOwnIdentity(accountId: string, actorId: string): Promise<void> {
    const actor = await this.db.selectFrom('actors').select('id')
      .where('id', '=', actorId).where('account_id', '=', accountId).where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!actor) throw moduleError('FORBIDDEN', 'That identity is not on this account')
  }

  private rulesFrom(preferences: unknown, actorId: string): StoredRule[] {
    return parseStoredRules(objectOrEmpty(objectOrEmpty(preferences)[QUIET_WORDS_PREFERENCE_KEY])[actorId])
  }

  async list(accountId: string, actorId: string) {
    await this.assertOwnIdentity(accountId, actorId)
    const row = await this.db.selectFrom('greenfield_account_app_preferences')
      .select('preferences').where('account_id', '=', accountId).executeTakeFirst()
    const items = this.rulesFrom(row?.preferences, actorId)
      .map(rule => this.dto(rule))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
    return {
      active: items.filter(item => item.state === 'active'),
      finished: items.filter(item => item.state === 'finished'),
      enforcement: QUIET_WORDS_ENFORCEMENT,
      maxRulesPerIdentity: MAX_QUIET_WORDS_PER_IDENTITY,
    }
  }

  /**
   * One locked read-modify-write of this identity's rule list. The row is
   * created empty first so two concurrent first writes serialise on the
   * row lock instead of racing an insert.
   */
  private async mutate<T>(accountId: string, actorId: string, change: (rules: StoredRule[]) => {rules: StoredRule[]; result: T}): Promise<T> {
    await this.assertOwnIdentity(accountId, actorId)
    return this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_account_app_preferences')
        .values({account_id: accountId, preferences: JSON.stringify({}) as any, version: 1, updated_at: this.now()})
        .onConflict(oc => oc.column('account_id').doNothing())
        .execute()
      const row = await trx.selectFrom('greenfield_account_app_preferences')
        .select('preferences').where('account_id', '=', accountId).forUpdate().executeTakeFirstOrThrow()
      const preferences = {...objectOrEmpty(row.preferences)}
      const byIdentity = {...objectOrEmpty(preferences[QUIET_WORDS_PREFERENCE_KEY])}
      const {rules, result} = change(parseStoredRules(byIdentity[actorId]))
      if (rules.length === 0) delete byIdentity[actorId]
      else byIdentity[actorId] = rules
      if (Object.keys(byIdentity).length === 0) delete preferences[QUIET_WORDS_PREFERENCE_KEY]
      else preferences[QUIET_WORDS_PREFERENCE_KEY] = byIdentity
      await trx.updateTable('greenfield_account_app_preferences')
        .set({preferences: JSON.stringify(preferences) as any, version: sql`version + 1` as any, updated_at: this.now()})
        .where('account_id', '=', accountId).execute()
      return result
    })
  }

  async create(accountId: string, actorId: string, body: unknown): Promise<QuietWordDto> {
    const input = strictBody(body, ['term', 'scope', 'duration', 'excludeFollowed'])
    const scope = input.scope ?? 'text-and-tags'
    if (!isScope(scope)) throw invalid('scope must be text-and-tags or tags-only')
    const duration = input.duration ?? 'forever'
    if (!isDuration(duration)) throw invalid('duration must be forever, 24h, 7d or 30d')
    if (input.excludeFollowed !== undefined && typeof input.excludeFollowed !== 'boolean') {
      throw invalid('excludeFollowed must be true or false')
    }
    const term = normalizeQuietTerm(input.term, scope)
    const now = this.now()
    const rule: StoredRule = {
      id: randomUUID(),
      term,
      scope,
      excludeFollowed: input.excludeFollowed === true,
      duration,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: expiresAtFor(duration, now),
    }
    return this.mutate(accountId, actorId, rules => {
      // One rule per term and scope, finished ones included: a finished
      // rule is renewed, not duplicated into a second Finished row.
      const duplicate = rules.find(existing =>
        existing.scope === scope && existing.term.toLowerCase() === term.toLowerCase())
      if (duplicate) {
        throw moduleError('CONFLICT', 'That quiet word already exists for this scope; renew it instead', {
          ruleId: duplicate.id,
          state: this.dto(duplicate).state,
        })
      }
      if (rules.length >= MAX_QUIET_WORDS_PER_IDENTITY) {
        throw invalid(`At most ${MAX_QUIET_WORDS_PER_IDENTITY} quiet words per identity`)
      }
      return {rules: [...rules, rule], result: this.dto(rule)}
    })
  }

  async renew(accountId: string, actorId: string, ruleId: string, body: unknown): Promise<QuietWordDto> {
    const input = strictBody(body, ['duration'])
    if (!isDuration(input.duration)) throw invalid('duration must be forever, 24h, 7d or 30d')
    const duration = input.duration
    const now = this.now()
    return this.mutate(accountId, actorId, rules => {
      const index = rules.findIndex(rule => rule.id === ruleId)
      if (index < 0) throw moduleError('NOT_FOUND', 'Quiet word not found')
      const renewed: StoredRule = {
        ...rules[index]!,
        duration,
        updatedAt: now.toISOString(),
        expiresAt: expiresAtFor(duration, now),
      }
      return {rules: rules.map((rule, at) => at === index ? renewed : rule), result: this.dto(renewed)}
    })
  }

  async remove(accountId: string, actorId: string, ruleId: string): Promise<{id: string; deleted: true}> {
    return this.mutate(accountId, actorId, rules => {
      if (!rules.some(rule => rule.id === ruleId)) throw moduleError('NOT_FOUND', 'Quiet word not found')
      return {rules: rules.filter(rule => rule.id !== ruleId), result: {id: ruleId, deleted: true as const}}
    })
  }

  /**
   * The viewer's active rules for one feed resolve, or null when nothing
   * can be hidden (signed out, no rules, or every rule finished) so the
   * caller keeps its single-fetch path unchanged. Followed authors are
   * loaded only when a rule actually excludes them.
   */
  async feedContext(viewerActorId: string | null): Promise<QuietWordsFeedContext | null> {
    if (!viewerActorId) return null
    const actor = await this.db.selectFrom('actors').select('account_id')
      .where('id', '=', viewerActorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) return null
    const row = await this.db.selectFrom('greenfield_account_app_preferences')
      .select('preferences').where('account_id', '=', actor.account_id).executeTakeFirst()
    const active = this.rulesFrom(row?.preferences, viewerActorId)
      .filter(rule => this.dto(rule).state === 'active')
    if (active.length === 0) return null
    const followedActorIds = new Set<string>()
    if (active.some(rule => rule.excludeFollowed)) {
      const follows = await this.db.selectFrom('follows').select('followed_actor_id')
        .where('follower_actor_id', '=', viewerActorId).where('deleted_at', 'is', null).execute()
      for (const follow of follows) followedActorIds.add(follow.followed_actor_id)
    }
    return {
      viewerActorId,
      rules: active.map(rule => ({rule, pattern: quietRulePattern(rule)})),
      followedActorIds,
    }
  }
}
