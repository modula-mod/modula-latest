import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Find 500, worker half: a locked space truly stops.
 *
 * A delivery whose data tags a module (moduleId) or a space
 * (lockedSpaceId) is suppressed while that space is locked for the
 * recipient — suppressed, not deferred, so a notification about
 * locked content never surfaces later out of context and its title
 * and body never reach a lock screen. An expired unlock window counts
 * as locked, matching the API.
 *
 * Honest scope: only tagged deliveries can be recognised. Producers
 * of module notifications must tag moduleId for this to cover them;
 * untagged social push is untouched, and no claim is made that it is
 * filtered. Untagged rows also never query the locked-space tables,
 * so the pass behaves exactly as before for them.
 */

export function lockedSpaceTags(data: unknown): {moduleId: string | null; lockedSpaceId: string | null} {
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {}
  const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 128
    ? value.trim() : null
  return {moduleId: text(record.moduleId), lockedSpaceId: text(record.lockedSpaceId)}
}

export async function isSuppressedByLockedSpace(
  db: ModulaWorkerDb,
  recipientActorId: string,
  data: unknown,
  now = new Date(),
): Promise<boolean> {
  const {moduleId, lockedSpaceId} = lockedSpaceTags(data)
  if (!moduleId && !lockedSpaceId) return false
  const result = await sql<{locked: boolean}>`
    SELECT EXISTS (
      SELECT 1
      FROM actors a
      JOIN greenfield_locked_spaces s ON s.account_id = a.account_id
      LEFT JOIN greenfield_locked_space_modules m ON m.space_id = s.space_id
      WHERE a.id = ${recipientActorId}
        AND (s.state <> 'unlocked' OR s.unlocked_until IS NULL OR s.unlocked_until <= ${now})
        AND ((${lockedSpaceId}::text IS NOT NULL AND s.space_id = ${lockedSpaceId})
          OR (${moduleId}::text IS NOT NULL AND m.module_id = ${moduleId}))
    ) AS locked
  `.execute(db)
  return result.rows[0]?.locked === true
}
