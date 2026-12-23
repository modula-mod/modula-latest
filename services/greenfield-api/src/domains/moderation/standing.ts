import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'

/**
 * Find 238, read-only slice: your own identity standing.
 *
 * One card per real moderation decision that affected the requesting
 * identity, read from the decisions the moderation flow actually records
 * (`moderation_actions` joined to the report it decided). Nothing is
 * invented around them:
 *
 * * Only decisions with an effect are listed — a recorded warning or a
 *   removal. A report that was dismissed, or is still open, is not a
 *   decision against this identity and never appears, so this endpoint
 *   cannot be used to learn that someone reported you.
 * * The reporter, the report text, the evidence, the reviewer and the
 *   reviewer's note are never selected, let alone returned. What is
 *   returned is the category the decision was recorded under, your own
 *   content it affected, when, and plainly what it did.
 * * These decisions carry no expiry and no restriction period in the
 *   backend, so none is claimed: there is no active/expired state, no
 *   queue position, no review time and no appeal route yet. The response
 *   says appeals are not available rather than offering a dead button.
 * * Ownership is proved in the query for every target type whose owner
 *   the server can verify. Message and other targets are not listed,
 *   because their ownership cannot be verified here; the response names
 *   the covered types so the list is never passed off as complete beyond
 *   them.
 *
 * No migration: every value already exists.
 */

export const STANDING_COVERED_TARGET_TYPES = [
  'post',
  'comment',
  'profile',
  'story',
  'live-stream',
  'module_review',
] as const

export type StandingDecision = {
  decisionId: string
  kind: 'warning_recorded' | 'content_removed'
  category: string
  targetType: string
  targetId: string
  decidedAt: string
  effect: string
}

export type IdentityStanding = {
  decisions: StandingDecision[]
  summary: {warnings: number; contentRemoved: number}
  coveredTargetTypes: string[]
  appeal: {available: false; reason: string}
  nextCursor: string | null
  generatedAt: string
}

const EFFECTS: Record<StandingDecision['kind'], string> = {
  warning_recorded: 'A warning was recorded. No content was removed by this decision.',
  content_removed: 'The content named here was removed or hidden by this decision.',
}

export const STANDING_MAX_LIMIT = 100

type Row = {
  decision_id: string
  action_type: string
  category: string
  target_type: string
  target_id: string
  created_at: Date
}

export class IdentityStandingService {
  constructor(private readonly db: ModulaDb) {}

  async standing(
    identity: {actorId: string; accountId: string},
    options: {limit?: number; cursor?: string | null} = {},
    now = new Date(),
  ): Promise<IdentityStanding> {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50) || 50, 1), STANDING_MAX_LIMIT)
    let cursor: {createdAt: Date; id: string} | null = null
    if (options.cursor) {
      const separator = options.cursor.lastIndexOf('|')
      const createdAt = new Date(options.cursor.slice(0, separator))
      const id = options.cursor.slice(separator + 1)
      if (separator < 1 || !id || Number.isNaN(createdAt.getTime())) {
        throw Object.assign(new Error('Invalid cursor'), {code: 'VALIDATION_FAILED'})
      }
      cursor = {createdAt, id}
    }
    const {actorId, accountId} = identity
    // Ownership, proved per target type. Deleted content still counts:
    // a removal is exactly the decision whose target is now deleted, so
    // filtering deleted rows out would hide the decisions that matter.
    const owned = sql<boolean>`(
      (r.target_type = 'post' AND EXISTS (
        SELECT 1 FROM posts p WHERE p.id::text = r.target_id AND p.author_actor_id::text = ${actorId}))
      OR (r.target_type = 'comment' AND EXISTS (
        SELECT 1 FROM greenfield_comments c
        WHERE c.comment_id::text = r.target_id AND c.author_actor_id::text = ${actorId}))
      OR (r.target_type = 'profile' AND EXISTS (
        SELECT 1 FROM profiles pr WHERE pr.id::text = r.target_id AND pr.actor_id::text = ${actorId}))
      OR (r.target_type = 'story' AND (
        EXISTS (SELECT 1 FROM greenfield_story_items si
          WHERE si.item_id::text = r.target_id AND si.owner_actor_id::text = ${actorId})
        OR EXISTS (SELECT 1 FROM greenfield_story_groups sg
          WHERE sg.group_id::text = r.target_id AND sg.owner_actor_id::text = ${actorId})))
      OR (r.target_type = 'live-stream' AND EXISTS (
        SELECT 1 FROM live_streams ls WHERE ls.id::text = r.target_id AND ls.host_actor_id::text = ${actorId}))
      OR (r.target_type = 'module_review' AND EXISTS (
        SELECT 1 FROM greenfield_module_reviews mr
        WHERE mr.review_id::text = r.target_id AND mr.account_id::text = ${accountId}))
    )`
    const decided = sql<boolean>`a.action_type IN ('warning_recorded', 'content_removed')
      AND r.deleted_at IS NULL AND ${owned}`

    const [page, totals] = await Promise.all([
      sql<Row>`
        SELECT a.id AS decision_id, a.action_type, r.category,
               r.target_type, r.target_id, a.created_at
        FROM moderation_actions a
        JOIN reports r ON r.id = a.report_id
        WHERE ${decided}
          ${cursor ? sql`AND (a.created_at, a.id) < (${cursor.createdAt}, ${cursor.id})` : sql``}
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT ${limit + 1}
      `.execute(this.db),
      sql<{action_type: string; total: string}>`
        SELECT a.action_type, count(*)::text AS total
        FROM moderation_actions a
        JOIN reports r ON r.id = a.report_id
        WHERE ${decided}
        GROUP BY a.action_type
      `.execute(this.db),
    ])

    const hasMore = page.rows.length > limit
    const rows = page.rows.slice(0, limit)
    const count = (kind: string) => Number(totals.rows.find(row => row.action_type === kind)?.total ?? 0)
    const last = rows[rows.length - 1]
    return {
      decisions: rows.map(row => {
        const kind = row.action_type as StandingDecision['kind']
        return {
          decisionId: row.decision_id,
          kind,
          category: row.category,
          targetType: row.target_type,
          targetId: row.target_id,
          decidedAt: new Date(row.created_at).toISOString(),
          effect: EFFECTS[kind],
        }
      }),
      summary: {warnings: count('warning_recorded'), contentRemoved: count('content_removed')},
      coveredTargetTypes: [...STANDING_COVERED_TARGET_TYPES],
      appeal: {
        available: false,
        reason: 'Appeals are not available yet. This list shows the decisions recorded against this identity; it does not start a review.',
      },
      nextCursor: hasMore && last ? `${new Date(last.created_at).toISOString()}|${last.decision_id}` : null,
      generatedAt: now.toISOString(),
    }
  }
}
