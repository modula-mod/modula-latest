import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {policyNormaliseHandle} from '../accounts/handle.js'

export type ImpersonationSignal = 'handle_similarity' | 'display_name_match' | 'report'
export type ImpersonationAlertState = 'open' | 'dismissed' | 'confirmed'

const MAX_SCAN_CANDIDATES = 5_000
const MAX_HANDLE_DISTANCE = 2

/** Lowercase, drop separators: 'Andrei.Modula' and 'andreimodula' collide. */
export function normalizeHandle(handle: string): string {
  return handle.replace(/^@/, '').toLowerCase().replace(/[._-]+/g, '')
}

/** Classic Levenshtein distance over the normalized handles. */
export function handleDistance(a: string, b: string): number {
  const left = normalizeHandle(a)
  const right = normalizeHandle(b)
  if (left === right) return 0
  const previous: number[] = Array.from({length: right.length + 1}, (_, index) => index)
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0]!
    previous[0] = i
    for (let j = 1; j <= right.length; j += 1) {
      const temp = previous[j]!
      const cost = left[i - 1] === right[j - 1] ? 0 : 1
      previous[j] = Math.min(previous[j]! + 1, previous[j - 1]! + 1, diagonal + cost)
      diagonal = temp
    }
  }
  return previous[right.length]!
}

/**
 * Display names compared the way a reader reads them: case, spacing and
 * diacritics folded, so "Stefan" with and without its diacritic is one
 * name. Handles are ASCII by validation; display names are not.
 */
export function normalizeDisplayName(name: string): string {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/**
 * One account impersonating another (P19, tightened 2026-12-12, Matei's
 * ideas Modula 16). Three corrections to the first version:
 *
 * 1. A separator or leet variant of the verified handle is the STRONGEST
 *    signal, not the same account. The old code returned null whenever
 *    the normalised handles were equal, so `andrei.modula` versus
 *    `andreimodula` -- the textbook impersonation -- could never alert.
 *    Only the identical handle (case aside) is the same account, and the
 *    scan already excludes the caller's own row. Distance is measured on
 *    the policy normalisation the handle namespace already uses, so
 *    `m0dula` and `modula` are distance 0 here too.
 * 2. An exact display-name match alone no longer alerts. Common
 *    Romanian names are common: two people called Andrei Popescu with
 *    unrelated handles are two people, and alerting on the name alone
 *    would fill the review queue with neighbours. The name corroborates
 *    a handle that is already close or that contains the verified
 *    handle; it is never sufficient by itself.
 * 3. Short handles get a shorter leash: distance 2 on a five-letter
 *    handle is a different word, so under seven characters only
 *    distance 1 (or a corroborated distance 2) alerts.
 *
 * An alert is a prompt for human review, never an action: nothing here
 * suspends, renames or labels the suspect.
 */
export function impersonationSignal(
  verifiedHandle: string,
  verifiedDisplayName: string,
  suspectHandle: string,
  suspectDisplayName: string,
): {signal: ImpersonationSignal; distance: number; displayNameMatch: boolean} | null {
  const raw = (h: string) => h.replace(/^@/, '').trim().toLowerCase()
  if (raw(verifiedHandle) === raw(suspectHandle)) return null
  const left = policyNormaliseHandle(normalizeHandle(verifiedHandle))
  const right = policyNormaliseHandle(normalizeHandle(suspectHandle))
  const distance = handleDistance(left, right)
  const verifiedName = normalizeDisplayName(verifiedDisplayName)
  const displayNameMatch = verifiedName.length > 0 && verifiedName === normalizeDisplayName(suspectDisplayName)
  if (distance === 0) return {signal: 'handle_similarity', distance, displayNameMatch}
  const shortest = Math.min(left.length, right.length)
  const allowed = shortest < 7 && !displayNameMatch ? 1 : MAX_HANDLE_DISTANCE
  if (distance <= allowed) return {signal: 'handle_similarity', distance, displayNameMatch}
  const contains = shortest >= 5 && (left.includes(right) || right.includes(left))
  if (displayNameMatch && (contains || distance <= MAX_HANDLE_DISTANCE + 1)) {
    return {signal: 'display_name_match', distance, displayNameMatch}
  }
  return null
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}
function conflict(message: string): never {
  throw Object.assign(new Error(message), {code: 'CONFLICT'})
}
function notFound(message: string): never {
  throw Object.assign(new Error(message), {code: 'NOT_FOUND'})
}
function optionalText(value: unknown, max: number) {
  if (value == null) return null
  const text = String(value).trim()
  if (!text) return null
  if (text.length > max) invalid(`Text exceeds ${max} characters`)
  return text
}
function requiredText(value: unknown, max: number) {
  const text = optionalText(value, max)
  if (!text) invalid('statement is required')
  return text
}

export class ImpersonationService {
  constructor(private readonly db: ModulaDb) {}

  /** Open-alert count for the verification status block. */
  async openAlertCount(accountId: string): Promise<number> {
    const row = await this.db
      .selectFrom('greenfield_verification_impersonation_alerts')
      .select(({fn}) => fn.count<number>('alert_id').as('count'))
      .where('verified_account_id', '=', accountId)
      .where('state', '=', 'open')
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  async listAlerts(accountId: string) {
    const rows = await this.db
      .selectFrom('greenfield_verification_impersonation_alerts')
      .selectAll()
      .where('verified_account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .limit(100)
      .execute()
    return rows.map(presentAlert)
  }

  async listAlertsForAdmin(state?: string) {
    let query = this.db
      .selectFrom('greenfield_verification_impersonation_alerts')
      .innerJoin('greenfield_accounts as verified', 'verified.account_id', 'greenfield_verification_impersonation_alerts.verified_account_id')
      .select([
        'greenfield_verification_impersonation_alerts.alert_id',
        'greenfield_verification_impersonation_alerts.suspect_handle',
        'greenfield_verification_impersonation_alerts.signal',
        'greenfield_verification_impersonation_alerts.state',
        'greenfield_verification_impersonation_alerts.created_at',
        'verified.primary_handle as verified_handle',
      ])
      .orderBy('greenfield_verification_impersonation_alerts.created_at', 'desc')
      .limit(100)
    if (state) query = query.where('greenfield_verification_impersonation_alerts.state', '=', state as ImpersonationAlertState)
    const rows = await query.execute()
    return rows.map(row => ({
      alertId: row.alert_id,
      verifiedHandle: row.verified_handle,
      suspectHandle: row.suspect_handle,
      signal: row.signal,
      state: row.state,
      createdAt: row.created_at.toISOString(),
    }))
  }

  async transitionAlert(adminActorId: string, alertId: string, input: Record<string, unknown>) {
    const alert = await this.db
      .selectFrom('greenfield_verification_impersonation_alerts')
      .selectAll()
      .where('alert_id', '=', alertId)
      .executeTakeFirst()
    if (!alert) notFound('Impersonation alert not found')
    const action = String(input.action ?? '')
    const next = action === 'dismiss' && alert.state === 'open' ? 'dismissed' : action === 'confirm' && alert.state === 'open' ? 'confirmed' : null
    if (!next) conflict(`Alert transition ${action || '(missing)'} is not allowed from ${alert.state}`)
    const reason = optionalText(input.reason, 1000)
    if (!reason) invalid('reason is required for this transition')
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_verification_impersonation_alerts')
        .set({state: next, resolved_at: now, resolved_by_actor_id: adminActorId, resolve_reason: reason})
        .where('alert_id', '=', alertId)
        .where('state', '=', 'open')
        .executeTakeFirstOrThrow()
      if (next === 'confirmed') {
        await trx
          .updateTable('greenfield_verification_impersonation_reports')
          .set({state: 'confirmed', reviewer_actor_id: adminActorId, review_reason: reason, revision: sql<number>`greenfield_verification_impersonation_reports.revision + 1`, updated_at: now})
          .where('report_id', '=', alert.report_id)
          .where('state', '=', 'open')
          .execute()
      }
    })
    const updated = await this.db
      .selectFrom('greenfield_verification_impersonation_alerts')
      .selectAll()
      .where('alert_id', '=', alertId)
      .executeTakeFirstOrThrow()
    return presentAlert(updated)
  }

  /**
   * Scan for accounts impersonating the caller's verified account. Only
   * verified accounts (any route) and paid-tier members are monitored; the
   * caller must already be one of those. Bounded: at most 5,000 recent
   * accounts, prefiltered in SQL by handle length / affix / display name,
   * then exact distance in code. New matches only — an open alert for the
   * same verified account, suspect handle and signal is never duplicated.
   */
  async scan(accountId: string) {
    const owner = await this.db
      .selectFrom('greenfield_accounts')
      .innerJoin('actors', 'actors.account_id', 'greenfield_accounts.account_id')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['greenfield_accounts.primary_handle as handle', 'profiles.display_name as display_name'])
      .where('greenfield_accounts.account_id', '=', accountId)
      .where('actors.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!owner) notFound('Account not found')
    const verified = await this.db
      .selectFrom('greenfield_verification_statuses')
      .select(['state', 'verification_type'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    const isVerified = verified?.state === 'verified'
    const paid = await this.db
      .selectFrom('greenfield_verified_tier_subscriptions')
      .select(['status', 'effective_at', 'expires_at'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    const now = new Date()
    const paidActive =
      Boolean(paid) &&
      (paid!.status === 'active' || paid!.status === 'grace') &&
      paid!.effective_at <= now &&
      (!paid!.expires_at || paid!.expires_at > now)
    if (!isVerified && !paidActive) {
      conflict('Impersonation monitoring requires a verified account or an active paid verified tier')
    }
    const normalized = normalizeHandle(owner.handle)
    const minLength = Math.max(1, owner.handle.length - (MAX_HANDLE_DISTANCE + 1))
    const maxLength = owner.handle.length + MAX_HANDLE_DISTANCE + 1
    const candidates = await this.db
      .selectFrom('greenfield_accounts as suspect')
      .innerJoin('actors as suspect_actor', 'suspect_actor.account_id', 'suspect.account_id')
      .innerJoin('profiles as suspect_profile', 'suspect_profile.actor_id', 'suspect_actor.id')
      .select([
        'suspect.account_id as account_id',
        'suspect.primary_handle as handle',
        'suspect_profile.display_name as display_name',
      ])
      .where('suspect.account_id', '<>', accountId)
      .where('suspect.status', '=', 'active')
      .where('suspect_actor.deleted_at', 'is', null)
      // Prefilter only: length within 3, either handle containing the other,
      // or an exact display-name match. The exact Levenshtein / name check
      // runs in code afterwards, so over-matching here only costs a scan.
      .where(
        sql<boolean>`(
          char_length("suspect"."primary_handle") BETWEEN ${minLength} AND ${maxLength}
          OR "suspect"."primary_handle" ILIKE ${`%${owner.handle}%`}
          OR ${owner.handle} ILIKE '%' || "suspect"."primary_handle" || '%'
          OR lower("suspect_profile"."display_name") = ${owner.display_name.toLowerCase()}
        )`,
      )
      .orderBy('suspect.created_at', 'desc')
      .limit(MAX_SCAN_CANDIDATES)
      .execute()
    const existing = await this.db
      .selectFrom('greenfield_verification_impersonation_alerts')
      .select(['suspect_handle', 'signal'])
      .where('verified_account_id', '=', accountId)
      .where('state', '=', 'open')
      .execute()
    const openKeys = new Set(existing.map(row => `${row.suspect_handle}|${row.signal}`))
    const created: Array<ReturnType<typeof presentAlert>> = []
    for (const candidate of candidates) {
      const match = impersonationSignal(owner.handle, owner.display_name, candidate.handle, candidate.display_name)
      if (!match) continue
      const key = `${candidate.handle}|${match.signal}`
      if (openKeys.has(key)) continue
      openKeys.add(key)
      const alertId = uuidv7()
      await this.db
        .insertInto('greenfield_verification_impersonation_alerts')
        .values({
          alert_id: alertId,
          verified_account_id: accountId,
          suspect_account_id: candidate.account_id,
          suspect_handle: candidate.handle,
          signal: match.signal,
          detail: {distance: match.distance, displayNameMatch: match.displayNameMatch, scan: true},
          state: 'open',
          report_id: null,
          created_at: now,
          resolved_at: null,
          resolved_by_actor_id: null,
          resolve_reason: null,
        })
        .execute()
      created.push({
        alertId,
        verifiedAccountId: accountId,
        suspectAccountId: candidate.account_id,
        suspectHandle: candidate.handle,
        signal: match.signal,
        detail: {distance: match.distance, displayNameMatch: match.displayNameMatch, scan: true},
        state: 'open',
        reportId: null,
        createdAt: now.toISOString(),
        resolvedAt: null,
      })
    }
    return {scanned: candidates.length, created: created.length, alerts: created}
  }

  /**
   * Report a suspected impersonation of a verified account. Anyone signed in
   * may report; the target must be verified (any route) or paid-tier, and
   * the suspect handle must be supplied. Creates the report and an open
   * alert for the impersonated account in one transaction.
   */
  async createReport(reporterAccountId: string, input: Record<string, unknown>) {
    const impersonatedHandle = String(input.impersonatedHandle ?? '').replace(/^@/, '').trim()
    if (!impersonatedHandle) invalid('impersonatedHandle is required')
    const suspectHandle = String(input.suspectHandle ?? '').replace(/^@/, '').trim()
    if (!suspectHandle) invalid('suspectHandle is required')
    const statement = requiredText(input.statement, 1000)
    const impersonated = await this.db
      .selectFrom('greenfield_accounts')
      .select(['account_id'])
      .where(sql`lower(primary_handle)`, '=', impersonatedHandle.toLowerCase())
      .executeTakeFirst()
    if (!impersonated) notFound('Impersonated account not found')
    if (impersonated.account_id === reporterAccountId) conflict('You cannot report impersonation of your own account')
    const status = await this.db
      .selectFrom('greenfield_verification_statuses')
      .select('state')
      .where('account_id', '=', impersonated.account_id)
      .executeTakeFirst()
    const paid = await this.db
      .selectFrom('greenfield_verified_tier_subscriptions')
      .select(['status', 'effective_at', 'expires_at'])
      .where('account_id', '=', impersonated.account_id)
      .executeTakeFirst()
    const now = new Date()
    const paidActive =
      Boolean(paid) &&
      (paid!.status === 'active' || paid!.status === 'grace') &&
      paid!.effective_at <= now &&
      (!paid!.expires_at || paid!.expires_at > now)
    if (status?.state !== 'verified' && !paidActive) {
      conflict('Impersonation reports target verified accounts or paid verified tier members')
    }
    const suspect = await this.db
      .selectFrom('greenfield_accounts')
      .select(['account_id', 'primary_handle'])
      .where(sql`lower(primary_handle)`, '=', suspectHandle.toLowerCase())
      .executeTakeFirst()
    const reportId = uuidv7()
    const alertId = uuidv7()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_verification_impersonation_reports')
        .values({
          report_id: reportId,
          reporter_account_id: reporterAccountId,
          impersonated_account_id: impersonated.account_id,
          suspect_account_id: suspect?.account_id ?? null,
          suspect_handle: suspect?.primary_handle ?? suspectHandle,
          statement,
          state: 'open',
          reviewer_actor_id: null,
          review_reason: null,
          revision: 1,
          created_at: now,
          updated_at: now,
        })
        .execute()
      await trx
        .insertInto('greenfield_verification_impersonation_alerts')
        .values({
          alert_id: alertId,
          verified_account_id: impersonated.account_id,
          suspect_account_id: suspect?.account_id ?? null,
          suspect_handle: suspect?.primary_handle ?? suspectHandle,
          signal: 'report',
          detail: {reportId, reporterAccountId},
          state: 'open',
          report_id: reportId,
          created_at: now,
          resolved_at: null,
          resolved_by_actor_id: null,
          resolve_reason: null,
        })
        .onConflict(oc =>
          oc
            .columns(['verified_account_id', 'suspect_handle', 'signal'])
            .where('state', '=', 'open')
            .doNothing(),
        )
        .execute()
    })
    return {reportId, alertId, impersonatedAccountId: impersonated.account_id, suspectHandle: suspect?.primary_handle ?? suspectHandle, state: 'open'}
  }
}

function presentAlert(row: {
  alert_id: string
  verified_account_id: string
  suspect_account_id: string | null
  suspect_handle: string
  signal: string
  detail: unknown
  state: string
  report_id: string | null
  created_at: Date
  resolved_at: Date | null
}) {
  return {
    alertId: row.alert_id,
    verifiedAccountId: row.verified_account_id,
    suspectAccountId: row.suspect_account_id,
    suspectHandle: row.suspect_handle,
    signal: row.signal,
    detail: row.detail,
    state: row.state,
    reportId: row.report_id,
    createdAt: row.created_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString() ?? null,
  }
}
