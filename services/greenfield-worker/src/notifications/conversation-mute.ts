import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Find 416, worker side — a muted conversation produces no new social
 * notification at all. Suppressing before the insert matters: the push
 * enqueue is a trigger on the notifications row, so a list-only filter
 * would still buzz the phone.
 *
 * The stored shape is owned by the API
 * (services/greenfield-api/src/domains/notifications/conversation-mute.ts):
 * one reserved key in the per-account app-preferences JSONB, keyed by
 * identity (actor) id, holding {postId, mutedAt} rows. This reader is
 * deliberately small and fails open only on malformed stored data, which
 * the API parser drops the same way — a corrupt row must not crash a job
 * or silently swallow every notification.
 *
 * Only the social category is ever suppressed, so a security or system
 * notification about the same post always arrives. A mention inside a
 * comment carries the comment id; it resolves to its post here. A comment
 * that no longer exists resolves to nothing and is not suppressed.
 */
export const CONVERSATION_MUTES_PREFERENCE_KEY = 'mutedConversationsV1'

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function mutedPostIdsFromPreferences(preferences: unknown, actorId: string): string[] {
  const rows = objectOrEmpty(objectOrEmpty(preferences)[CONVERSATION_MUTES_PREFERENCE_KEY])[actorId]
  if (!Array.isArray(rows)) return []
  const postIds: string[] = []
  for (const raw of rows.slice(0, 500)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const row = raw as Record<string, unknown>
    if (typeof row.postId !== 'string' || !row.postId || row.postId.length > 128) continue
    if (typeof row.mutedAt !== 'string' || Number.isNaN(Date.parse(row.mutedAt))) continue
    if (!postIds.includes(row.postId)) postIds.push(row.postId)
  }
  return postIds
}

export async function conversationIsMuted(
  db: ModulaWorkerDb,
  input: {recipientActorId: string; category: string; resourceType?: string | null; resourceId?: string | null},
): Promise<boolean> {
  if (input.category !== 'social' || !input.resourceId) return false
  if (input.resourceType !== 'post' && input.resourceType !== 'comment') return false
  const found = await sql<{preferences: unknown}>`
    SELECT p.preferences
    FROM actors a
    JOIN greenfield_account_app_preferences p ON p.account_id = a.account_id
    WHERE a.id = ${input.recipientActorId} AND a.deleted_at IS NULL
  `.execute(db)
  const muted = mutedPostIdsFromPreferences(found.rows[0]?.preferences, input.recipientActorId)
  if (muted.length === 0) return false
  if (input.resourceType === 'post') return muted.includes(input.resourceId)
  const comment = await sql<{post_id: string}>`
    SELECT post_id FROM greenfield_comments WHERE comment_id = ${input.resourceId}
  `.execute(db)
  const postId = comment.rows[0]?.post_id
  return Boolean(postId && muted.includes(postId))
}
