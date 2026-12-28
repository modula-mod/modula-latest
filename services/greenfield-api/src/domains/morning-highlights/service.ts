import {createHash} from 'node:crypto'
import type {SocialPostDto} from '@modula/api-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {resolveAppPreferences} from '../../settings-v2/preferences.js'
import {PostRepository} from '../posts/repository.js'

/**
 * Find 884 — Morning Highlights, the slice the existing schema honestly
 * supports without a migration.
 *
 * What this is: an opt-in, caller-initiated private daily selection over
 * the caller's OWN saved posts. Nothing recommended, nothing sponsored,
 * nobody else's saves, and nothing the caller could not already read.
 *
 * Opt-in is real storage, not a claim: the `highlights.morning` app
 * preference (default off, set through the existing app-preferences
 * endpoint). While it is off this service does not even read the saves.
 * There are no notifications and no scheduling — the caller asks, the
 * server answers, nothing is sent anywhere.
 *
 * Near-term repeats without stored review history: the eligible pool is
 * put in a stable per-actor order (sha256 of actor and post id) and cut
 * into disjoint daily batches. For an unchanged pool and batch size,
 * consecutive days never repeat an item and every item appears exactly
 * once per cycle — stronger than lowering a probability, and provable.
 * The honest limits of that guarantee: saving, unsaving or losing access
 * to a post changes the pool and therefore the rotation, a different
 * batch size is a different rotation, and a pool no larger than the
 * batch necessarily returns whole every day. No review history is stored,
 * so the server never knows what was actually seen, kept or discarded.
 *
 * Authorisation is re-evaluated at read time, never inherited from the
 * moment of saving. The pool query excludes unsaved rows, deleted posts,
 * community-hidden/removed posts and authors blocked in either
 * direction; every selected post is then hydrated through the canonical
 * PostRepository.getById, which re-checks deletion, blocks, audience
 * (public / followers / private) and community visibility for this
 * caller. A selected post that no longer passes is dropped and counted
 * in `skippedUnavailable`, never backfilled from another day's batch
 * (backfilling would break the disjoint rotation) and never leaked.
 *
 * The original source stays reachable: each item names the saved post,
 * when it was saved, and the caller's own live collections holding it.
 *
 * Explicitly unavailable (no tables exist, none are faked): Vault Notes
 * highlights and anchors, reading highlights, stored review history,
 * keep/discard, per-collection or per-source frequency tuning,
 * notifications, scheduling and offline state.
 */

export const MORNING_HIGHLIGHTS_POOL_LIMIT = 1000
export const MORNING_HIGHLIGHTS_DEFAULT_LIMIT = 5
export const MORNING_HIGHLIGHTS_MAX_LIMIT = 10

export const MORNING_HIGHLIGHTS_UNAVAILABLE = [
  'vaultNotesHighlights',
  'readingHighlights',
  'reviewHistory',
  'keepDiscard',
  'perCollectionFrequency',
  'notifications',
  'scheduling',
  'offline',
] as const

export type MorningHighlightItem = {
  sourceType: 'savedPost'
  postId: string
  savedAt: string
  collections: Array<{id: string; name: string}>
  post: SocialPostDto
}

export type MorningHighlights = {
  enabled: boolean
  date: string
  limit: number
  /** Eligible own saves in the rotation; null while opted out (not read). */
  poolSize: number | null
  /** True when only the most recent eligible saves fit the pool cap. */
  poolCapped: boolean
  /** Days in one full rotation at this batch size; null for an empty pool. */
  cycleDays: number | null
  /** 1-based day of the cycle this date falls on; null for an empty pool. */
  cycleDay: number | null
  /** Selected posts the canonical read check refused at read time. */
  skippedUnavailable: number
  selection: 'deterministic-disjoint-rotation'
  items: MorningHighlightItem[]
  unavailable: readonly string[]
}

type PoolRow = {save_id: string; post_id: string; saved_at: Date}

export class MorningHighlightsService {
  private readonly posts: PostRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
  }

  async get(
    actorId: string,
    accountId: string,
    options: {date?: string; limit?: number} = {},
  ): Promise<MorningHighlights> {
    const {date, dayIndex} = parseHighlightDate(options.date)
    const limit = parseHighlightLimit(options.limit)
    const base = {
      date,
      limit,
      selection: 'deterministic-disjoint-rotation' as const,
      unavailable: MORNING_HIGHLIGHTS_UNAVAILABLE,
    }

    const preferenceRow = await this.db
      .selectFrom('greenfield_account_app_preferences')
      .select(['preferences'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (resolveAppPreferences(preferenceRow?.preferences)['highlights.morning'] !== true) {
      return {...base, enabled: false, poolSize: null, poolCapped: false,
        cycleDays: null, cycleDay: null, skippedUnavailable: 0, items: []}
    }

    // One row past the cap, only to report capping honestly. The cap keeps
    // the most recent eligible saves; ordering is total so the capped pool
    // is itself deterministic.
    const pool = await sql<PoolRow>`
      SELECT save.id AS save_id, save.post_id, save.created_at AS saved_at
      FROM post_saves save
      JOIN posts post ON post.id = save.post_id
      WHERE save.actor_id = ${actorId}
        AND save.deleted_at IS NULL
        AND post.deleted_at IS NULL
        AND (post.community_moderation_state IS NULL
             OR post.community_moderation_state = 'visible')
        AND NOT EXISTS (
          SELECT 1 FROM blocks block
          WHERE block.deleted_at IS NULL
            AND ((block.blocker_actor_id = ${actorId}
                  AND block.blocked_actor_id = post.author_actor_id)
              OR (block.blocker_actor_id = post.author_actor_id
                  AND block.blocked_actor_id = ${actorId}))
        )
      ORDER BY save.created_at DESC, save.id DESC
      LIMIT ${MORNING_HIGHLIGHTS_POOL_LIMIT + 1}`.execute(this.db)
    const poolCapped = pool.rows.length > MORNING_HIGHLIGHTS_POOL_LIMIT
    const eligible = poolCapped ? pool.rows.slice(0, MORNING_HIGHLIGHTS_POOL_LIMIT) : pool.rows
    if (eligible.length === 0) {
      return {...base, enabled: true, poolSize: 0, poolCapped: false,
        cycleDays: null, cycleDay: null, skippedUnavailable: 0, items: []}
    }

    const rotation = [...eligible].sort((a, b) => {
      const byHash = rotationKey(actorId, a.post_id).localeCompare(rotationKey(actorId, b.post_id))
      return byHash !== 0 ? byHash : a.post_id.localeCompare(b.post_id)
    })
    const cycleDays = Math.ceil(rotation.length / limit)
    const slot = ((dayIndex % cycleDays) + cycleDays) % cycleDays
    const selected = rotation.slice(slot * limit, slot * limit + limit)

    const hydrated = await Promise.all(selected.map(async row => ({
      row,
      post: await this.posts.getById(row.post_id, actorId),
    })))
    const surviving = hydrated.filter(
      (entry): entry is {row: PoolRow; post: SocialPostDto} => entry.post !== null,
    )
    const collectionsBySave = await this.ownCollectionsBySave(
      actorId,
      surviving.map(entry => entry.row.save_id),
    )

    return {
      ...base,
      enabled: true,
      poolSize: eligible.length,
      poolCapped,
      cycleDays,
      cycleDay: slot + 1,
      skippedUnavailable: selected.length - surviving.length,
      items: surviving.map(entry => ({
        sourceType: 'savedPost' as const,
        postId: entry.row.post_id,
        savedAt: new Date(entry.row.saved_at).toISOString(),
        collections: collectionsBySave.get(entry.row.save_id) ?? [],
        post: {...entry.post, saved: true},
      })),
    }
  }

  /** The caller's own live collections holding each save; nobody else's. */
  private async ownCollectionsBySave(
    actorId: string,
    saveIds: string[],
  ): Promise<Map<string, Array<{id: string; name: string}>>> {
    const bySave = new Map<string, Array<{id: string; name: string}>>()
    if (saveIds.length === 0) return bySave
    const rows = await this.db
      .selectFrom('greenfield_saved_collection_items as item')
      .innerJoin('greenfield_saved_collections as collection',
        'collection.collection_id', 'item.collection_id')
      .select(['item.save_id', 'collection.collection_id', 'collection.name'])
      .where('item.save_id', 'in', saveIds)
      .where('item.deleted_at', 'is', null)
      .where('collection.owner_actor_id', '=', actorId)
      .where('collection.deleted_at', 'is', null)
      .orderBy('collection.name', 'asc')
      .orderBy('collection.collection_id', 'asc')
      .execute()
    for (const row of rows) {
      const list = bySave.get(row.save_id) ?? []
      list.push({id: row.collection_id, name: row.name})
      bySave.set(row.save_id, list)
    }
    return bySave
  }
}

function rotationKey(actorId: string, postId: string): string {
  return createHash('sha256').update(`${actorId}:${postId}`).digest('hex')
}

/**
 * A calendar date, defaulting to today in UTC. A caller may name its own
 * local date; there is no scheduling or time-zone delivery to reconcile.
 * Impossible dates (30 February) are refused, never rolled over.
 */
export function parseHighlightDate(value: string | undefined): {date: string; dayIndex: number} {
  const date = value ?? new Date().toISOString().slice(0, 10)
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) throw validation('Date must be YYYY-MM-DD')
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utc = Date.UTC(year, month - 1, day)
  const check = new Date(utc)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw validation('Date must be a real calendar date')
  }
  return {date, dayIndex: Math.floor(utc / 86_400_000)}
}

export function parseHighlightLimit(value: number | undefined): number {
  if (value === undefined) return MORNING_HIGHLIGHTS_DEFAULT_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > MORNING_HIGHLIGHTS_MAX_LIMIT) {
    throw validation(`Limit must be between 1 and ${MORNING_HIGHLIGHTS_MAX_LIMIT}`)
  }
  return value
}

function validation(message: string) {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}
