import type {AlgorithmTopicControlDto, TopicPreference} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {extractHashtags} from '../search/serializers/post.js'
import {normalizeHashtag} from './hashtag-utils.js'

/**
 * "Your Algorithm" topic controls (P10, migration 142; IG "Your Algorithm",
 * Dec 2025–Jun 2026).
 *
 * A signed-in user stores one preference per hashtag topic:
 * - `more`: show me more of this topic.
 * - `less`: show me less of this topic.
 * - `muted`: never show me this topic in Explore.
 *
 * The controls are user-editable recommendations tuning, not blocks: they
 * do not hide posts anywhere else, and they never affect an explicit
 * hashtag timeline or topic feed (tapping a tag is an explicit request).
 * Today they are applied by the Explore grid only (see explore.ts and
 * PostRepository.listExplore); applying them to the for-you home feed is
 * a follow-up — the home ranking is shared infrastructure and changing
 * its scores needs its own review.
 *
 * Precedence when a post carries several controlled tags: muted wins
 * (the post is excluded from Explore); otherwise any `more` tag boosts;
 * otherwise any `less` tag demotes. The SQL CASE in listExplore and the
 * JS mirror below must stay identical — a pagination session scores the
 * same post the same way in both.
 */

export const TOPIC_PREFERENCES: ReadonlyArray<TopicPreference> = ['more', 'less', 'muted']

/** Score multipliers applied on top of the ranking-v1 score in Explore. */
export const TOPIC_MORE_BOOST = 1.5
export const TOPIC_LESS_DEMOTE = 0.25

export type AlgorithmControlMap = {
  more: string[]
  less: string[]
  muted: string[]
}

export function validateTopicPreference(raw: unknown): TopicPreference {
  if (typeof raw !== 'string' || !(TOPIC_PREFERENCES as ReadonlyArray<string>).includes(raw)) {
    throw moduleError('VALIDATION_FAILED', 'preference must be one of more, less, muted')
  }
  return raw as TopicPreference
}

/** The Explore multiplier for a post's tags, mirroring the SQL CASE exactly. */
export function exploreMultiplierForTags(tags: string[], controls: AlgorithmControlMap): number {
  const set = new Set(tags)
  if (controls.more.some(tag => set.has(tag))) return TOPIC_MORE_BOOST
  if (controls.less.some(tag => set.has(tag))) return TOPIC_LESS_DEMOTE
  return 1
}

export function exploreMultiplierForText(text: string | null | undefined, controls: AlgorithmControlMap): number {
  return exploreMultiplierForTags(extractHashtags(text), controls)
}

export class AlgorithmControlsService {
  constructor(private readonly db: ModulaDb) {}

  async listControls(accountId: string): Promise<AlgorithmTopicControlDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_algorithm_topic_controls')
      .selectAll()
      .where('account_id', '=', accountId)
      .orderBy('updated_at', 'desc')
      .execute()
    return rows.map(row => ({
      tag: row.tag,
      preference: row.preference,
      updatedAt: row.updated_at.toISOString(),
    }))
  }

  async getControlMap(accountId: string | null): Promise<AlgorithmControlMap> {
    const empty: AlgorithmControlMap = {more: [], less: [], muted: []}
    if (!accountId) return empty
    const rows = await this.db
      .selectFrom('greenfield_algorithm_topic_controls')
      .select(['tag', 'preference'])
      .where('account_id', '=', accountId)
      .execute()
    for (const row of rows) empty[row.preference].push(row.tag)
    return empty
  }

  async setControl(accountId: string, tag: string, preference: TopicPreference): Promise<AlgorithmTopicControlDto> {
    const normalized = normalizeHashtag(tag)
    const row = await this.db
      .insertInto('greenfield_algorithm_topic_controls')
      .values({account_id: accountId, tag: normalized, preference})
      .onConflict(oc =>
        oc.columns(['account_id', 'tag']).doUpdateSet({preference, updated_at: new Date()}),
      )
      .returningAll()
      .executeTakeFirstOrThrow()
    return {tag: row.tag, preference: row.preference, updatedAt: row.updated_at.toISOString()}
  }

  async deleteControl(accountId: string, tag: string): Promise<{tag: string; removed: boolean}> {
    const normalized = normalizeHashtag(tag)
    const deleted = await this.db
      .deleteFrom('greenfield_algorithm_topic_controls')
      .where('account_id', '=', accountId)
      .where('tag', '=', normalized)
      .executeTakeFirst()
    return {tag: normalized, removed: Number(deleted.numDeletedRows) > 0}
  }
}
