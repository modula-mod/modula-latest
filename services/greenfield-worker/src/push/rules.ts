import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Notification trigger rules (automations): a small rules engine.
 *
 * A rule is a registry entry below — key, qualifier query, copy, deep link
 * and config defaults — plus its `notification_rules` row (migration 120),
 * which carries the admin-editable enabled flag and config overrides. Adding
 * the next rule means one registry entry + one seed row, not a new table or
 * endpoint. The admin API only reads/edits rule rows; it never fires a rule.
 *
 * The sweep runs on the worker main loop (daily, see RULES_SWEEP_INTERVAL_MS
 * and main.ts). For each enabled rule it qualifies candidates, applies the
 * anti-spam guards, and enqueues a `push_deliveries` row (category
 * 'system') plus one `notification_rule_fires` audit row, in one
 * transaction per candidate. Delivery itself still runs through
 * `runPushPass`, so the push toggle and quiet hours are enforced at
 * dispatch time exactly like a manual send — this sweep never sends
 * anything directly and never invents a second delivery path.
 *
 * Anti-spam guards, in order, per rule per account:
 *   1. rule disabled in `notification_rules` → whole rule skipped
 *   2. push opt-out (`push_notification_preferences.push_enabled = false`;
 *      a missing preferences row counts as enabled) → skipped, no fire row
 *   3. cooldown: a fire inside the last `cooldownDays` (default 7) → skipped
 *   4. max fires: `maxFires` (default 3) already fired → skipped, permanently
 *      until an admin raises the cap; setting the avatar also stops it, since
 *      the qualifier no longer matches (the condition resolving ends nudges)
 *   5. no active push token (no APNs device, no web subscription) → skipped,
 *      no fire row (a skip is not a send, so it is not audited as a fire;
 *      it is counted in the sweep summary the worker logs)
 *   6. same-day dedup: a unique index on (rule_key, actor_id, fired date)
 *      guards against two sweeps racing; a collision counts as skipped
 */

export const RULES_SWEEP_INTERVAL_MS = 24 * 60 * 60_000
export const RULE_COOLDOWN_DAYS_DEFAULT = 7
export const RULE_MAX_FIRES_DEFAULT = 3

export type RuleCandidate = {
  accountId: string
  actorId: string
  handle: string
  displayName: string
}

export interface RuleConfig {
  cooldownDays: number
  maxFires: number
  title?: string
  body?: string
  deepLink?: string
}

export interface NotificationRuleDefinition {
  key: string
  name: string
  description: string
  title: string
  body: string
  deepLinkFor: (candidate: RuleCandidate) => string
  configDefaults: {cooldownDays: number; maxFires: number}
  qualify: (db: ModulaWorkerDb) => Promise<RuleCandidate[]>
}

export type RulesSweepSummary = {
  rulesChecked: number
  candidates: number
  enqueued: number
  skipped: {noToken: number; optedOut: number; cooldown: number; maxFires: number; duplicate: number}
  errors: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Stored config (admin-editable) over the registry defaults; bad values fall back. */
export function resolveRuleConfig(definition: NotificationRuleDefinition, stored: unknown): RuleConfig {
  const raw = isRecord(stored) ? stored : {}
  const cooldownDays =
    typeof raw.cooldownDays === 'number' && Number.isInteger(raw.cooldownDays) && raw.cooldownDays >= 1 && raw.cooldownDays <= 365
      ? raw.cooldownDays
      : definition.configDefaults.cooldownDays
  const maxFires =
    typeof raw.maxFires === 'number' && Number.isInteger(raw.maxFires) && raw.maxFires >= 1 && raw.maxFires <= 100
      ? raw.maxFires
      : definition.configDefaults.maxFires
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : undefined
  const body = typeof raw.body === 'string' && raw.body.trim() ? raw.body.trim() : undefined
  const deepLink = typeof raw.deepLink === 'string' && raw.deepLink.trim() ? raw.deepLink.trim() : undefined
  return {cooldownDays, maxFires, ...(title ? {title} : {}), ...(body ? {body} : {}), ...(deepLink ? {deepLink} : {})}
}

/**
 * no_profile_picture: the account's primary actor has no avatar.
 *
 * The avatar lives on `profiles.avatar_url` (migration 001, nullable, no
 * default — registration leaves it NULL; setting a picture writes the media
 * URL, clearing it writes NULL again). "No picture" is NULL or blank.
 * One row per account: the primary actor is the earliest-created actor for
 * the account (the same definition the admin send path uses). Test accounts
 * (`greenfield_accounts.is_test_account`, migration 109) never qualify.
 * Deleted actors/profiles and non-active accounts never qualify.
 */
async function qualifyNoProfilePicture(db: ModulaWorkerDb): Promise<RuleCandidate[]> {
  const result = await sql<RuleCandidate>`
    SELECT a.account_id AS "accountId", a.id AS "actorId", p.handle AS "handle", p.display_name AS "displayName"
    FROM actors a
    JOIN profiles p ON p.actor_id = a.id
    JOIN greenfield_accounts ga ON ga.account_id = a.account_id
    WHERE a.deleted_at IS NULL
      AND p.deleted_at IS NULL
      AND ga.status = 'active'
      AND NOT ga.is_test_account
      AND (p.avatar_url IS NULL OR btrim(p.avatar_url) = '')
      AND NOT EXISTS (
        SELECT 1 FROM actors earlier
        WHERE earlier.account_id = a.account_id AND earlier.created_at < a.created_at
      )
    ORDER BY a.created_at
  `.execute(db)
  return result.rows
}

export const NO_PROFILE_PICTURE_RULE: NotificationRuleDefinition = {
  key: 'no_profile_picture',
  name: 'No profile picture',
  description: 'Nudge accounts that have no profile picture yet, so people can recognise them.',
  title: 'Add a profile picture',
  body: 'Add a photo so people recognise you — it only takes a moment.',
  deepLinkFor: candidate => `modula://profile/${encodeURIComponent(candidate.handle)}`,
  configDefaults: {cooldownDays: RULE_COOLDOWN_DAYS_DEFAULT, maxFires: RULE_MAX_FIRES_DEFAULT},
  qualify: qualifyNoProfilePicture,
}

/** Registry: the next rule is one entry here + one seed row. */
export const NOTIFICATION_RULES: NotificationRuleDefinition[] = [NO_PROFILE_PICTURE_RULE]

type FireChannel = 'web' | 'apns' | 'both'

async function fireCandidate(
  db: ModulaWorkerDb,
  definition: NotificationRuleDefinition,
  config: RuleConfig,
  candidate: RuleCandidate,
  now: Date,
  summary: RulesSweepSummary,
): Promise<void> {
  try {
    await db.transaction().execute(async trx => {
      const prefs = await trx
        .selectFrom('push_notification_preferences')
        .select('push_enabled')
        .where('actor_id', '=', candidate.actorId)
        .executeTakeFirst()
      if (prefs && !prefs.push_enabled) {
        summary.skipped.optedOut++
        return
      }
      const cooldownSince = new Date(now.getTime() - config.cooldownDays * 24 * 60 * 60_000)
      const recent = await trx
        .selectFrom('notification_rule_fires')
        .select('id')
        .where('rule_key', '=', definition.key)
        .where('account_id', '=', candidate.accountId)
        .where('fired_at', '>', cooldownSince)
        .limit(1)
        .executeTakeFirst()
      if (recent) {
        summary.skipped.cooldown++
        return
      }
      const fired = await trx
        .selectFrom('notification_rule_fires')
        .select(({fn}) => fn.count<number>('id').as('total'))
        .where('rule_key', '=', definition.key)
        .where('account_id', '=', candidate.accountId)
        .executeTakeFirstOrThrow()
      if (Number(fired.total) >= config.maxFires) {
        summary.skipped.maxFires++
        return
      }
      const [apnsToken, webSub] = await Promise.all([
        trx.selectFrom('push_device_tokens').select('id').where('actor_id', '=', candidate.actorId).where('disabled_at', 'is', null).limit(1).executeTakeFirst(),
        trx.selectFrom('web_push_subscriptions').select('id').where('actor_id', '=', candidate.actorId).where('disabled_at', 'is', null).limit(1).executeTakeFirst(),
      ])
      if (!apnsToken && !webSub) {
        summary.skipped.noToken++
        return
      }
      const channel: FireChannel = apnsToken && webSub ? 'both' : apnsToken ? 'apns' : 'web'
      const title = config.title ?? definition.title
      const body = config.body ?? definition.body
      const deepLink = config.deepLink ?? definition.deepLinkFor(candidate)
      const fireId = randomUUID()
      const deliveryId = randomUUID()
      await trx
        .insertInto('push_deliveries')
        .values({
          id: deliveryId,
          recipient_actor_id: candidate.actorId,
          category: 'system',
          actor_id: null,
          title: title.slice(0, 120),
          body: body.slice(0, 1000),
          deep_link: deepLink,
          thread_id: `notification-rule:${definition.key}`,
          data: {source: 'notification-rule', ruleKey: definition.key, fireId},
        } as any)
        .execute()
      await trx
        .insertInto('notification_rule_fires')
        .values({
          id: fireId,
          rule_key: definition.key,
          account_id: candidate.accountId,
          actor_id: candidate.actorId,
          channel,
          title: title.slice(0, 120),
          body: body.slice(0, 1000),
          deep_link: deepLink,
          delivery_id: deliveryId,
          fired_at: now,
        } as any)
        .execute()
      summary.enqueued++
    })
  } catch (error) {
    // Same-day dedup backstop (unique index on rule_key, actor_id, fired
    // date): a racing sweep already fired for this actor today.
    if ((error as any)?.code === '23505') {
      summary.skipped.duplicate++
      return
    }
    summary.errors++
  }
}

/**
 * One sweep over every registered rule. Pure DB work: qualify, guard,
 * enqueue. A failure for one candidate is counted and the sweep continues;
 * a failure loading a rule's row skips that rule. Quiet hours are NOT
 * checked here — `runPushPass` defers the enqueued delivery until quiet
 * hours end, exactly like a manual send.
 */
export async function runRulesPass(
  db: ModulaWorkerDb,
  options: {now?: () => Date} = {},
): Promise<RulesSweepSummary> {
  const now = (options.now ?? (() => new Date()))()
  const summary: RulesSweepSummary = {
    rulesChecked: 0,
    candidates: 0,
    enqueued: 0,
    skipped: {noToken: 0, optedOut: 0, cooldown: 0, maxFires: 0, duplicate: 0},
    errors: 0,
  }
  for (const definition of NOTIFICATION_RULES) {
    let row: {enabled: boolean; config: unknown} | undefined
    try {
      row = await db.selectFrom('notification_rules').select(['enabled', 'config']).where('key', '=', definition.key).executeTakeFirst()
    } catch {
      summary.errors++
      continue
    }
    if (!row || !row.enabled) continue
    summary.rulesChecked++
    const config = resolveRuleConfig(definition, row.config)
    let candidates: RuleCandidate[]
    try {
      candidates = await definition.qualify(db)
    } catch {
      summary.errors++
      continue
    }
    summary.candidates += candidates.length
    for (const candidate of candidates) {
      await fireCandidate(db, definition, config, candidate, now, summary)
    }
  }
  return summary
}
