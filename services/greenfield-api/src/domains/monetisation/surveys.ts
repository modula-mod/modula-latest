import {randomUUID} from 'node:crypto'
import type {ModulaDb} from '../../database/client.js'
import {domainError} from '../attachments/policy.js'

/**
 * Find 602 — joining and leaving reasons beside creator analytics.
 *
 * Fail-closed on real money state: an answer can only attach to the
 * caller's own real subscription row (147), a join answer only once that
 * subscription actually became active (never pending_payment), and a
 * leave answer only AFTER cancellation has already been recorded
 * (cancelling/cancelled) — cancellation never waits on a survey, so
 * there is no dark pattern to build a client around. While creator
 * monetisation is not live there are no such rows and every write is
 * refused; nothing is simulated.
 *
 * Reason codes only, no free text. The creator read delays leave
 * answers by seven days, suppresses any kind/tier/reason group under
 * five, and reports response coverage so biased small samples are
 * visible as such. Individual fans are never returned.
 */

export const SURVEY_REASONS = {
  join: ['content', 'community', 'support_creator', 'exclusive_posts', 'recommendation', 'other'],
  leave: ['price', 'not_using', 'content_changed', 'too_much', 'other'],
} as const
export type SurveyKind = keyof typeof SURVEY_REASONS
export const SURVEY_MIN_GROUP = 5
export const SURVEY_LEAVE_DELAY_MS = 7 * 24 * 60 * 60 * 1000

export function validateSurvey(kind: unknown, reasonCode: unknown): {kind: SurveyKind; reasonCode: string} {
  if (kind !== 'join' && kind !== 'leave') throw domainError('kind must be join or leave', 'VALIDATION_FAILED')
  if (typeof reasonCode !== 'string' || !(SURVEY_REASONS[kind] as readonly string[]).includes(reasonCode)) {
    throw domainError(`reasonCode must be one of: ${SURVEY_REASONS[kind].join(', ')}`, 'VALIDATION_FAILED')
  }
  return {kind, reasonCode}
}

export function surveyEligible(kind: SurveyKind, status: string): boolean {
  return kind === 'join'
    ? ['active', 'cancelling', 'past_due', 'cancelled'].includes(status)
    : ['cancelling', 'cancelled'].includes(status)
}

export type SurveyRow = {kind: SurveyKind; tier_id: string; reason_code: string; created_at: Date}

/** Delayed, small-group-suppressed aggregate. Pure, so it is unit-tested. */
export function aggregateSurveys(rows: SurveyRow[], now: Date) {
  const visible = rows.filter(row =>
    row.kind === 'join' || row.created_at.getTime() <= now.getTime() - SURVEY_LEAVE_DELAY_MS)
  const groups = new Map<string, {kind: SurveyKind; tierId: string; reasonCode: string; count: number}>()
  for (const row of visible) {
    const key = `${row.kind}|${row.tier_id}|${row.reason_code}`
    const group = groups.get(key) ?? {kind: row.kind, tierId: row.tier_id, reasonCode: row.reason_code, count: 0}
    group.count += 1
    groups.set(key, group)
  }
  const all = [...groups.values()]
  return {
    groups: all.filter(group => group.count >= SURVEY_MIN_GROUP)
      .sort((a, b) => a.kind.localeCompare(b.kind) || b.count - a.count),
    suppressedGroups: all.filter(group => group.count < SURVEY_MIN_GROUP).length,
    minGroup: SURVEY_MIN_GROUP,
    leaveDelayDays: 7,
  }
}

export class CreatorSurveyService {
  constructor(private readonly db: ModulaDb) {}

  async submit(accountId: string, subscriptionId: string, input: Record<string, unknown>) {
    const {kind, reasonCode} = validateSurvey(input.kind, input.reasonCode)
    const subscription = await this.db.selectFrom('greenfield_creator_subscriptions').selectAll()
      .where('subscription_id', '=', subscriptionId).where('fan_account_id', '=', accountId)
      .executeTakeFirst()
    // Unknown and someone else's subscription are the same 404.
    if (!subscription) throw domainError('Subscription not found', 'NOT_FOUND')
    if (!surveyEligible(kind, subscription.status)) {
      throw domainError(
        kind === 'leave'
          ? 'A leaving reason can only be given after cancellation has completed'
          : 'A joining reason needs a subscription that actually became active',
        'CONFLICT')
    }
    const inserted = await this.db.insertInto('greenfield_creator_subscription_surveys').values({
      survey_id: randomUUID(), subscription_id: subscriptionId, fan_account_id: accountId,
      creator_account_id: subscription.creator_account_id, tier_id: subscription.tier_id,
      kind, reason_code: reasonCode, created_at: new Date(),
    }).onConflict(conflict => conflict.columns(['subscription_id', 'kind']).doNothing())
      .returning('survey_id').executeTakeFirst()
    if (!inserted) throw domainError('You have already answered this survey', 'CONFLICT')
    return {kind, reasonCode, voluntary: true as const}
  }

  async creatorSummary(creatorAccountId: string) {
    const [rows, subscriptions] = await Promise.all([
      this.db.selectFrom('greenfield_creator_subscription_surveys')
        .select(['kind', 'tier_id', 'reason_code', 'created_at'])
        .where('creator_account_id', '=', creatorAccountId).execute(),
      this.db.selectFrom('greenfield_creator_subscriptions').select(['status'])
        .where('creator_account_id', '=', creatorAccountId).execute(),
    ])
    const eligible = (kind: SurveyKind) => subscriptions.filter(row => surveyEligible(kind, row.status)).length
    const coverage = (kind: SurveyKind) => {
      const responses = rows.filter(row => row.kind === kind).length
      const total = eligible(kind)
      return {responses, eligible: total, percent: total === 0 ? null : Math.round((responses / total) * 100)}
    }
    return {
      ...aggregateSurveys(rows as SurveyRow[], new Date()),
      coverage: {join: coverage('join'), leave: coverage('leave')},
      note: 'Voluntary answers only. Small groups are hidden and leaving reasons are delayed, so no individual can be identified.',
    }
  }
}
