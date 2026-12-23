import {sql} from 'kysely'
import type {IdentityTopicsDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {ProfileRepository} from '../profiles/repository.js'

/**
 * Explainable discovery (find 855), derived from rows that already
 * exist. No new table, no recommendation score nobody can inspect,
 * and no claim wider than the query that ran. Related posts
 * (find 415) deliberately do not live here: PR #561 owns the single
 * related-posts registration, so this service must not register a
 * second, competing contract for the same route.
 *
 * Identity topics are frequent public hashtags, not chosen subjects:
 * no chosen-topic store exists yet, so the response says
 * `chosen: false`. Counts are distinct public, non-deleted,
 * not-community-hidden posts by that identity, which is never more
 * than the identity shelf can show, and an identity the viewer may
 * not see is indistinguishable from an unknown handle.
 */

export class ExplainableDiscoveryService {
  private readonly profiles: ProfileRepository

  constructor(private readonly db: ModulaDb) {
    this.profiles = new ProfileRepository(db)
  }

  async identityTopics(handle: string, viewerActorId: string | null, limit: number): Promise<IdentityTopicsDto | null> {
    const profile = await this.profiles.getByHandle(handle, viewerActorId)
    if (!profile) return null
    const actor = await this.db
      .selectFrom('profiles')
      .select('actor_id')
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()
    // The same token shape extractHashtags uses: start of text or
    // whitespace, then 1..80 letters, numbers, underscores or hyphens.
    // A tag repeated in one post counts once; the display casing is
    // the most recent post's, so #ModulaNative stays readable.
    const result = await sql<{tag: string; display_tag: string; post_count: number; last_used_at: Date}>`
      WITH tokens AS (
        SELECT p.id, p.created_at, lower(m[2]) AS tag, m[2] AS raw
        FROM posts p,
          regexp_matches(coalesce(p.text, ''), '(^|[[:space:]])#([[:alnum:]_-]{1,80})', 'g') AS m
        WHERE p.author_actor_id = ${actor.actor_id}
          AND p.deleted_at IS NULL
          AND p.audience = 'public'
          AND (p.community_moderation_state IS NULL OR p.community_moderation_state = 'visible')
          AND (p.community_id IS NULL OR EXISTS (
            SELECT 1 FROM greenfield_communities c
            WHERE c.community_id = p.community_id AND c.deleted_at IS NULL AND c.visibility = 'public'
          ))
      )
      SELECT tag,
        (array_agg(raw ORDER BY created_at DESC, id DESC))[1] AS display_tag,
        count(DISTINCT id)::int AS post_count,
        max(created_at) AS last_used_at
      FROM tokens
      GROUP BY tag
      ORDER BY post_count DESC, last_used_at DESC, tag ASC
      LIMIT ${limit}`.execute(this.db)
    return {
      handle: profile.handle,
      basis: {kind: 'frequent-public-hashtags', chosen: false, scope: 'public-non-deleted-posts'},
      items: result.rows.map(row => ({
        tag: row.tag,
        displayTag: row.display_tag,
        postCount: Number(row.post_count),
        lastUsedAt: new Date(row.last_used_at).toISOString(),
      })),
    }
  }
}
