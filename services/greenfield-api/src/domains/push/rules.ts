import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

/**
 * Admin read/write surface for notification trigger rules.
 *
 * The rules themselves live in the worker registry
 * (services/greenfield-worker/src/push/rules.ts): a rule is a registry entry
 * (key + qualifier + copy + deep link + config defaults). This service only
 * reads and edits the `notification_rules` rows the sweep consults, and
 * reads the `notification_rule_fires` audit log. It never fires a rule.
 *
 * Config keys an admin may set (per rule, merged over the stored config):
 *   cooldownDays — whole days between fires for one account (1..365)
 *   maxFires     — total fires for one account before the rule stops (1..100)
 *   title/body   — copy overrides; when absent the registry defaults apply
 *   deepLink     — deep-link override; must start with modula://
 */

export const RULE_CONFIG_KEYS = ['cooldownDays', 'maxFires', 'title', 'body', 'deepLink'] as const
export type RuleConfigKey = (typeof RULE_CONFIG_KEYS)[number]

export interface RuleConfigPatch {
  cooldownDays?: unknown
  maxFires?: unknown
  title?: unknown
  body?: unknown
  deepLink?: unknown
}

export interface RuleUpdatePatch {
  enabled?: unknown
  config?: unknown
}

export interface NotificationRuleDto {
  key: string
  name: string
  description: string
  enabled: boolean
  config: Record<string, unknown>
  lastFiredAt: string | null
  totalFires: number
  createdAt: string
  updatedAt: string
}

export interface NotificationRuleFireDto {
  id: string
  ruleKey: string
  accountId: string
  actorId: string
  channel: 'web' | 'apns' | 'both'
  title: string
  body: string
  deepLink: string | null
  deliveryId: string
  deliveryStatus: Database['push_deliveries']['status'] | null
  firedAt: string
}

function validation(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateConfigPatch(patch: unknown): Record<string, unknown> {
  if (!isRecord(patch)) throw validation('config must be an object')
  for (const key of Object.keys(patch)) {
    if (!(RULE_CONFIG_KEYS as readonly string[]).includes(key)) throw validation(`config.${key} is not a known rule setting`)
  }
  const out: Record<string, unknown> = {}
  if (patch.cooldownDays !== undefined) {
    if (typeof patch.cooldownDays !== 'number' || !Number.isInteger(patch.cooldownDays) || patch.cooldownDays < 1 || patch.cooldownDays > 365) {
      throw validation('config.cooldownDays must be a whole number of days between 1 and 365')
    }
    out.cooldownDays = patch.cooldownDays
  }
  if (patch.maxFires !== undefined) {
    if (typeof patch.maxFires !== 'number' || !Number.isInteger(patch.maxFires) || patch.maxFires < 1 || patch.maxFires > 100) {
      throw validation('config.maxFires must be a whole number between 1 and 100')
    }
    out.maxFires = patch.maxFires
  }
  if (patch.title !== undefined) {
    if (typeof patch.title !== 'string' || !patch.title.trim() || patch.title.trim().length > 120) {
      throw validation('config.title must be 1..120 characters')
    }
    out.title = patch.title.trim()
  }
  if (patch.body !== undefined) {
    if (typeof patch.body !== 'string' || !patch.body.trim() || patch.body.trim().length > 1000) {
      throw validation('config.body must be 1..1000 characters')
    }
    out.body = patch.body.trim()
  }
  if (patch.deepLink !== undefined) {
    if (typeof patch.deepLink !== 'string' || !patch.deepLink.trim() || patch.deepLink.trim().length > 500 || !patch.deepLink.trim().startsWith('modula://')) {
      throw validation('config.deepLink must start with modula:// and be at most 500 characters')
    }
    out.deepLink = patch.deepLink.trim()
  }
  return out
}

function toDto(
  row: Database['notification_rules'] & {last_fired_at: Date | null; total_fires: number | string},
): NotificationRuleDto {
  return {
    key: row.key,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    config: isRecord(row.config) ? row.config : {},
    lastFiredAt: row.last_fired_at ? new Date(row.last_fired_at).toISOString() : null,
    totalFires: Number(row.total_fires ?? 0),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

export class NotificationRulesService {
  constructor(private readonly db: ModulaDb) {}

  async list(): Promise<NotificationRuleDto[]> {
    const rows = await this.db
      .selectFrom('notification_rules')
      .leftJoin('notification_rule_fires', 'notification_rule_fires.rule_key', 'notification_rules.key')
      .select([
        'notification_rules.key',
        'notification_rules.name',
        'notification_rules.description',
        'notification_rules.enabled',
        'notification_rules.config',
        'notification_rules.created_at',
        'notification_rules.updated_at',
        ({fn}) => fn.max<Date>('notification_rule_fires.fired_at').as('last_fired_at'),
        ({fn}) => fn.count<number>('notification_rule_fires.id').as('total_fires'),
      ])
      .groupBy('notification_rules.key')
      .orderBy('notification_rules.key')
      .execute()
    return rows.map(row => toDto(row as any))
  }

  async get(key: string): Promise<NotificationRuleDto> {
    const rows = await this.list()
    const found = rows.find(row => row.key === key)
    if (!found) throw notFound(`Unknown notification rule: ${key}`)
    return found
  }

  async update(key: string, patch: RuleUpdatePatch): Promise<NotificationRuleDto> {
    if (!isRecord(patch)) throw validation('body must be an object')
    if (patch.enabled === undefined && patch.config === undefined) {
      throw validation('nothing to update: send enabled and/or config')
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw validation('enabled must be a boolean')
    }
    const configPatch = patch.config === undefined ? null : validateConfigPatch(patch.config)
    const updated = await this.db.transaction().execute(async trx => {
      const current = await trx
        .selectFrom('notification_rules')
        .selectAll()
        .where('key', '=', key)
        .executeTakeFirst()
      if (!current) throw notFound(`Unknown notification rule: ${key}`)
      const set: Record<string, unknown> = {updated_at: new Date()}
      if (patch.enabled !== undefined) set.enabled = patch.enabled
      if (configPatch) set.config = JSON.stringify({...((isRecord(current.config) ? current.config : {}) as Record<string, unknown>), ...configPatch})
      return trx
        .updateTable('notification_rules')
        .set(set as any)
        .where('key', '=', key)
        .returningAll()
        .executeTakeFirstOrThrow()
    })
    void updated
    return this.get(key)
  }

  async listFires(
    key: string,
    options: {limit?: number; offset?: number} = {},
  ): Promise<{fires: NotificationRuleFireDto[]; total: number}> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100)
    const offset = Math.max(options.offset ?? 0, 0)
    const rule = await this.db.selectFrom('notification_rules').select('key').where('key', '=', key).executeTakeFirst()
    if (!rule) throw notFound(`Unknown notification rule: ${key}`)
    const [rows, total] = await Promise.all([
      this.db
        .selectFrom('notification_rule_fires')
        .leftJoin('push_deliveries', 'push_deliveries.id', 'notification_rule_fires.delivery_id')
        .select([
          'notification_rule_fires.id',
          'notification_rule_fires.rule_key',
          'notification_rule_fires.account_id',
          'notification_rule_fires.actor_id',
          'notification_rule_fires.channel',
          'notification_rule_fires.title',
          'notification_rule_fires.body',
          'notification_rule_fires.deep_link',
          'notification_rule_fires.delivery_id',
          'notification_rule_fires.fired_at',
          'push_deliveries.status as delivery_status',
        ])
        .where('notification_rule_fires.rule_key', '=', key)
        .orderBy('notification_rule_fires.fired_at', 'desc')
        .orderBy('notification_rule_fires.id', 'desc')
        .limit(limit)
        .offset(offset)
        .execute(),
      this.db
        .selectFrom('notification_rule_fires')
        .select(({fn}) => fn.count<number>('id').as('total'))
        .where('rule_key', '=', key)
        .executeTakeFirstOrThrow(),
    ])
    return {
      fires: rows.map(row => ({
        id: row.id,
        ruleKey: row.rule_key,
        accountId: row.account_id,
        actorId: row.actor_id,
        channel: row.channel,
        title: row.title,
        body: row.body,
        deepLink: row.deep_link,
        deliveryId: row.delivery_id,
        deliveryStatus: (row as any).delivery_status ?? null,
        firedAt: row.fired_at.toISOString(),
      })),
      total: Number(total.total),
    }
  }
}
