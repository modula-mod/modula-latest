import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'

/**
 * Per-identity notification corrections (find 30, migration 186).
 *
 * The only inputs to priority beyond the notification's own kind are these
 * explicit rules -- no behavioural signals are collected or read. A rule is
 * created from a real notification the identity received (the scope is the
 * one the classifier recorded on that row, never a client-supplied string),
 * is listed back to the identity, and can be deleted. Corrections apply to
 * future notifications; the row that prompted the correction keeps the tier
 * and reason it actually arrived with.
 */
export type PriorityCorrection = 'snooze' | 'less_like_this' | 'always_interrupt'

export type NotificationPriorityRuleDto = {
  id: string
  scopeLabel: string
  action: 'digest' | 'always_interrupt' | 'snooze'
  snoozeUntil: string | null
  updatedAt: string
}

const MAX_SNOOZE_HOURS = 24 * 30

function validationError(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

export class NotificationPriorityRules {
  constructor(private readonly db: ModulaDb) {}

  async list(actorId: string): Promise<NotificationPriorityRuleDto[]> {
    // An expired snooze is no longer a rule; remove it rather than showing
    // a correction that does nothing.
    await sql`
      DELETE FROM notification_priority_rules
      WHERE recipient_actor_id = ${actorId} AND action = 'snooze' AND snooze_until <= NOW()`.execute(this.db)
    const rows = await sql<{id: string; scope_label: string; action: NotificationPriorityRuleDto['action']; snooze_until: Date | null; updated_at: Date}>`
      SELECT id, scope_label, action, snooze_until, updated_at
      FROM notification_priority_rules
      WHERE recipient_actor_id = ${actorId}
      ORDER BY updated_at DESC, id`.execute(this.db)
    return rows.rows.map(row => ({
      id: row.id,
      scopeLabel: row.scope_label,
      action: row.action,
      snoozeUntil: row.snooze_until?.toISOString() ?? null,
      updatedAt: row.updated_at.toISOString(),
    }))
  }

  async correct(
    actorId: string,
    notificationId: string,
    input: {action?: unknown; snoozeHours?: unknown},
  ): Promise<NotificationPriorityRuleDto | null> {
    const action = input.action
    if (action !== 'snooze' && action !== 'less_like_this' && action !== 'always_interrupt') {
      throw validationError('action must be snooze, less_like_this or always_interrupt')
    }
    let snoozeUntil: Date | null = null
    if (action === 'snooze') {
      const hours = input.snoozeHours === undefined ? 24 : Number(input.snoozeHours)
      if (!Number.isFinite(hours) || hours < 1 || hours > MAX_SNOOZE_HOURS) {
        throw validationError(`snoozeHours must be between 1 and ${MAX_SNOOZE_HOURS}`)
      }
      snoozeUntil = new Date(Date.now() + hours * 3_600_000)
    }
    const found = await sql<{priority_scope: string | null; type: string; category: string; resource_type: string | null; display_name: string | null; handle: string | null}>`
      SELECT n.priority_scope, n.type, n.category, n.resource_type, p.display_name, p.handle
      FROM notifications n
      LEFT JOIN profiles p ON p.actor_id = n.actor_id AND p.deleted_at IS NULL
      WHERE n.id = ${notificationId} AND n.recipient_actor_id = ${actorId} AND n.deleted_at IS NULL`.execute(this.db)
    const notification = found.rows[0]
    if (!notification) return null
    if (notification.type === 'admin_announcement') {
      // The Activity mirror of an operator broadcast: it never pushes or
      // digests, so a priority rule for it would do nothing. The existing
      // admin_announcement_enabled preference is the real control.
      throw validationError('Announcements never join your digest or send a second push. Turn them off in notification settings instead.')
    }
    if (!notification.priority_scope) {
      // Pre-migration row: it arrived before scopes were recorded, so there
      // is no honest scope to correct from it.
      throw Object.assign(new Error('This notification arrived before priority rules, so it cannot be corrected. Newer ones can.'), {code: 'VALIDATION_FAILED'})
    }
    const label = scopeLabel(notification)
    const stored = action === 'less_like_this' ? 'digest' : action
    const now = new Date()
    const rows = await sql<{id: string; scope_label: string; action: NotificationPriorityRuleDto['action']; snooze_until: Date | null; updated_at: Date}>`
      INSERT INTO notification_priority_rules (id, recipient_actor_id, scope_key, scope_label, action, snooze_until, created_at, updated_at)
      VALUES (${randomUUID()}, ${actorId}, ${notification.priority_scope}, ${label}, ${stored}, ${snoozeUntil}, ${now}, ${now})
      ON CONFLICT (recipient_actor_id, scope_key) DO UPDATE
        SET scope_label = EXCLUDED.scope_label, action = EXCLUDED.action,
            snooze_until = EXCLUDED.snooze_until, updated_at = EXCLUDED.updated_at
      RETURNING id, scope_label, action, snooze_until, updated_at`.execute(this.db)
    const row = rows.rows[0]!
    return {id: row.id, scopeLabel: row.scope_label, action: row.action, snoozeUntil: row.snooze_until?.toISOString() ?? null, updatedAt: row.updated_at.toISOString()}
  }

  async remove(actorId: string, ruleId: string): Promise<boolean> {
    const rows = await sql<{id: string}>`
      DELETE FROM notification_priority_rules
      WHERE id = ${ruleId} AND recipient_actor_id = ${actorId}
      RETURNING id`.execute(this.db)
    return rows.rows.length > 0
  }
}

function scopeLabel(n: {priority_scope: string | null; type: string; category: string; resource_type: string | null; display_name: string | null; handle: string | null}): string {
  const kind = n.type.replaceAll('_', ' ')
  if (n.priority_scope?.startsWith('module:')) {
    return `Module notifications (${n.resource_type ?? n.category})`.slice(0, 200)
  }
  if (n.priority_scope?.startsWith('actor:')) {
    const who = n.display_name ?? (n.handle ? `@${n.handle}` : 'this person')
    return `${kind} from ${who}`.slice(0, 200)
  }
  return `${n.category} ${kind} notifications`.slice(0, 200)
}
