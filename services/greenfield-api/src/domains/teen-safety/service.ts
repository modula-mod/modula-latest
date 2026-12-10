/**
 * P17 Teen Accounts + Family Centre — service.
 *
 * TikTok Family Pairing / IG Teen Accounts model, Modula way:
 *   - age-gated defaults: under-18 accounts are private by default,
 *     stricter messaging, sensitive-content limits, screen-time and
 *     quiet-hours limits;
 *   - parental links: a parent links to a teen, the teen accepts, the
 *     parent sees activity summaries (time spent, follows, reports) and
 *     can set limits — but NEVER DM content (no conversations, no
 *     messages, not even message counts);
 *   - reporting on behalf: a linked parent can file a report for their
 *     teen.
 *
 * Policy values (age thresholds, defaults, parent visibility) are
 * CONFIG (AppConfig.teenSafety) — the service reads them, never
 * literals. The date of birth itself is never returned in a DTO; only
 * the derived age group is.
 *
 * Enforcement hooks used by other domains (all fail-closed when the
 * feature is disabled they no-op):
 *   - assertPublicVisibilityAllowed — profile visibility changes
 *   - assertDirectMessageAllowed — DM creation
 *   - recordTeenHeartbeat — presence heartbeat -> daily active minutes
 *   - isTeenInQuietHours — push dispatch suppression
 */
import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  FamilyChildDto,
  FamilyChildSummaryDto,
  FamilyLinkDto,
  FamilyProfileDto,
  FamilySummaryReport,
  TeenAgeDto,
  TeenAgeGroup,
  TeenMessagingMode,
  TeenSafetySettingsDto,
  UpdateChildLimitsInput,
  UpdateTeenSafetySettingsInput,
} from '@modula/api-contracts'
import {TEEN_SAFETY_DEFAULTS, type TeenSafetyConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {
  ageGroupForDateOfBirth,
  ageOn,
  defaultTeenSettingsValues,
  isMessagingModeAtLeastAsStrict,
  isQuietHours,
  isUsableDateOfBirth,
  isValidTimeZone,
  parseDateOfBirth,
  quietWindowCovers,
  utcDayString,
} from './policy.js'

function fail(code: 'VALIDATION_FAILED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT', message: string): never {
  throw Object.assign(new Error(message), {code})
}

/**
 * A query executor: the pool database or a caller's transaction.
 *
 * RULE: a guard called from inside another domain's transaction MUST run
 * its queries on that transaction, never on the pool. A pool query from
 * inside a transaction that holds an advisory lock deadlocks the pool
 * under concurrency: the lock-holder waits for a free pool connection
 * while every connection is held by a transaction waiting on the lock
 * (pool max 10; the 12-way concurrent DM creation test hangs forever).
 * Every guard below therefore takes an optional executor, defaulting to
 * the pool for standalone callers.
 */
type Executor = ModulaDb | Transaction<Database>

type SettingsRow = Database['greenfield_teen_safety_settings']
type LinkRow = Database['greenfield_family_links']

export const PARENT_CAN_SEE = ['time spent', 'follows', 'reports']
export const PARENT_CANNOT_SEE = ['DM content', 'message text', 'message counts', 'call content']

export class TeenSafetyService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: TeenSafetyConfig = TEEN_SAFETY_DEFAULTS,
  ) {}

  // ---- age -------------------------------------------------------------

  async dateOfBirthForActor(actorId: string, executor: Executor = this.db): Promise<Date | null> {
    const row = await executor
      .selectFrom('actors as a')
      .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
      .select('ga.date_of_birth')
      .where('a.id', '=', actorId)
      .where('a.deleted_at', 'is', null)
      .executeTakeFirst()
    return row?.date_of_birth ?? null
  }

  async ageGroupForActor(actorId: string, now: Date = new Date(), executor: Executor = this.db): Promise<TeenAgeGroup> {
    return ageGroupForDateOfBirth(await this.dateOfBirthForActor(actorId, executor), now, this.config)
  }

  /** The owner's own age record. Never served to anyone else. */
  async getAge(actorId: string, now: Date = new Date()): Promise<TeenAgeDto> {
    const dateOfBirth = await this.dateOfBirthForActor(actorId)
    return {
      ageGroup: ageGroupForDateOfBirth(dateOfBirth, now, this.config),
      dateOfBirthSet: dateOfBirth !== null,
      dateOfBirth: dateOfBirth ? dateOfBirth.toISOString().slice(0, 10) : null,
    }
  }

  /**
   * Set the date of birth once. Immutable afterwards — a teen cannot age
   * themselves out of the defaults (changing it is a support flow, not an
   * API call). The moment an account becomes a known teen, its public
   * profile flips to followers-only and its safety settings are created
   * with the age-appropriate defaults.
   */
  async setDateOfBirth(actorId: string, rawValue: unknown, now: Date = new Date()): Promise<TeenAgeDto> {
    const dateOfBirth = parseDateOfBirth(rawValue)
    if (!dateOfBirth) fail('VALIDATION_FAILED', 'dateOfBirth must be a valid date (YYYY-MM-DD)')
    if (!isUsableDateOfBirth(dateOfBirth, now)) {
      fail('VALIDATION_FAILED', 'dateOfBirth must be a past date for an age of at most 120')
    }
    const ageGroup = ageGroupForDateOfBirth(dateOfBirth, now, this.config)
    await this.db.transaction().execute(async trx => {
      const account = await trx
        .selectFrom('actors as a')
        .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
        .select(['ga.account_id', 'ga.date_of_birth'])
        .where('a.id', '=', actorId)
        .where('a.deleted_at', 'is', null)
        .executeTakeFirst()
      if (!account) fail('NOT_FOUND', 'Account not found')
      if (account.date_of_birth) fail('CONFLICT', 'Date of birth is already set and cannot be changed here')
      await trx
        .updateTable('greenfield_accounts')
        .set({date_of_birth: dateOfBirth})
        .where('account_id', '=', account.account_id)
        .execute()
      if (ageGroup === 'teen' || ageGroup === 'young-teen') {
        await trx
          .updateTable('profiles')
          .set({visibility: 'followers', updated_at: now, version: sql<number>`version + 1`})
          .where('actor_id', '=', actorId)
          .where('visibility', '=', 'public')
          .where('deleted_at', 'is', null)
          .execute()
        await this.ensureSettingsInTransaction(trx, actorId, ageGroup)
      }
    })
    return {ageGroup, dateOfBirthSet: true, dateOfBirth: dateOfBirth.toISOString().slice(0, 10)}
  }

  // ---- settings ----------------------------------------------------------

  /** Settings row with age-appropriate defaults (inserted when missing). */
  async ensureSettings(actorId: string, executor?: Executor): Promise<SettingsRow> {
    if (executor) {
      const ageGroup = await this.ageGroupForActor(actorId, new Date(), executor)
      return this.ensureSettingsInTransaction(executor, actorId, ageGroup)
    }
    return this.db.transaction().execute(async trx => {
      const ageGroup = await this.ageGroupForActor(actorId)
      return this.ensureSettingsInTransaction(trx, actorId, ageGroup)
    })
  }

  private async ensureSettingsInTransaction(
    trx: Executor,
    actorId: string,
    ageGroup: TeenAgeGroup,
  ): Promise<SettingsRow> {
    const now = new Date()
    const inserted = await trx
      .insertInto('greenfield_teen_safety_settings')
      .values({
        actor_id: actorId,
        ...defaultTeenSettingsValues(this.config, ageGroup),
        created_at: now,
        updated_at: now,
        version: 1,
      })
      .onConflict(oc => oc.column('actor_id').doNothing())
      .returningAll()
      .executeTakeFirst()
    if (inserted) return inserted
    const existing = await trx
      .selectFrom('greenfield_teen_safety_settings')
      .selectAll()
      .where('actor_id', '=', actorId)
      .executeTakeFirstOrThrow()
    return existing
  }

  async getSettings(actorId: string, now: Date = new Date()): Promise<TeenSafetySettingsDto> {
    const ageGroup = await this.ageGroupForActor(actorId, now)
    if (ageGroup !== 'teen' && ageGroup !== 'young-teen') {
      // Adults and unknown-age accounts never get a persisted settings row
      // from a read: quiet hours are a teen protection, not an adult
      // default. The DTO is built from the defaults with quiet hours
      // reported off, so no client treats the adult as quiet-hour active.
      const row: SettingsRow = {
        actor_id: actorId,
        ...defaultTeenSettingsValues(this.config, ageGroup),
        quiet_hours_enabled: false,
        created_at: now,
        updated_at: now,
        version: 1,
      }
      return this.settingsDto(actorId, row, ageGroup, now)
    }
    const row = await this.ensureSettings(actorId)
    return this.settingsDto(actorId, row, ageGroup, now)
  }

  private settingsDto(actorId: string, row: SettingsRow, ageGroup: TeenAgeGroup, now: Date): TeenSafetySettingsDto {
    return {
      actorId,
      ageGroup,
      dailyScreenTimeMinutes: row.daily_screen_time_minutes ?? this.config.defaultDailyScreenTimeMinutes,
      limitsSetByParent: row.limits_set_by_parent,
      quietHoursEnabled: row.quiet_hours_enabled,
      quietHoursStart: row.quiet_hours_start,
      quietHoursEnd: row.quiet_hours_end,
      quietHoursTimeZone: row.quiet_hours_time_zone,
      quietHoursActiveNow: isQuietHours(now, {
        enabled: row.quiet_hours_enabled,
        start: row.quiet_hours_start,
        end: row.quiet_hours_end,
        timeZone: row.quiet_hours_time_zone,
      }),
      messagingMode: row.messaging_mode,
      sensitiveContentLimited: row.sensitive_content_limited,
      downloadsEnabled: row.downloads_enabled,
      allowPublicProfile: row.allow_public_profile,
      allowPublicProfileGrantedByActorId: row.allow_public_profile_granted_by_actor_id,
      updatedAt: row.updated_at.toISOString(),
    }
  }

  /**
   * Update limits. A teen may only ever tighten their own limits (screen
   * time down, quiet hours on or widened, messaging stricter, sensitive
   * limits on, downloads off); loosening requires a linked parent.
   */
  async updateSettings(
    actorId: string,
    patch: UpdateTeenSafetySettingsInput,
    opts: {byParent: boolean},
    now: Date = new Date(),
  ): Promise<TeenSafetySettingsDto> {
    const row = await this.ensureSettings(actorId)
    const ageGroup = await this.ageGroupForActor(actorId, now)
    const next = this.validatedSettingsPatch(row, patch, opts.byParent, ageGroup)
    const updated = await this.db
      .updateTable('greenfield_teen_safety_settings')
      .set({...next, limits_set_by_parent: opts.byParent ? true : row.limits_set_by_parent, updated_at: now, version: row.version + 1})
      .where('actor_id', '=', actorId)
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.settingsDto(actorId, updated, ageGroup, now)
  }

  private validatedSettingsPatch(
    row: SettingsRow,
    patch: UpdateTeenSafetySettingsInput,
    byParent: boolean,
    _ageGroup: TeenAgeGroup,
  ): Partial<SettingsRow> {
    const next: Partial<SettingsRow> = {}
    if (patch.dailyScreenTimeMinutes !== undefined) {
      const value = patch.dailyScreenTimeMinutes
      if (value !== null && (!Number.isInteger(value) || value < 0 || value > 1440)) {
        fail('VALIDATION_FAILED', 'dailyScreenTimeMinutes must be null or an integer between 0 and 1440')
      }
      const effective = value ?? this.config.defaultDailyScreenTimeMinutes
      const current = row.daily_screen_time_minutes ?? this.config.defaultDailyScreenTimeMinutes
      if (!byParent && effective > current) {
        fail('FORBIDDEN', 'Only a linked parent can raise the daily screen-time limit')
      }
      next.daily_screen_time_minutes = value
    }
    const quietStart = patch.quietHoursStart ?? row.quiet_hours_start
    const quietEnd = patch.quietHoursEnd ?? row.quiet_hours_end
    if (patch.quietHoursStart !== undefined && (!Number.isInteger(patch.quietHoursStart) || patch.quietHoursStart < 0 || patch.quietHoursStart > 23)) {
      fail('VALIDATION_FAILED', 'quietHoursStart must be an integer hour between 0 and 23')
    }
    if (patch.quietHoursEnd !== undefined && (!Number.isInteger(patch.quietHoursEnd) || patch.quietHoursEnd < 0 || patch.quietHoursEnd > 23)) {
      fail('VALIDATION_FAILED', 'quietHoursEnd must be an integer hour between 0 and 23')
    }
    if (!byParent && (patch.quietHoursStart !== undefined || patch.quietHoursEnd !== undefined)) {
      if (!quietWindowCovers({start: quietStart, end: quietEnd}, {start: row.quiet_hours_start, end: row.quiet_hours_end})) {
        fail('FORBIDDEN', 'Only a linked parent can narrow quiet hours')
      }
    }
    if (patch.quietHoursStart !== undefined) next.quiet_hours_start = patch.quietHoursStart
    if (patch.quietHoursEnd !== undefined) next.quiet_hours_end = patch.quietHoursEnd
    if (patch.quietHoursEnabled !== undefined) {
      if (!byParent && patch.quietHoursEnabled === false && row.quiet_hours_enabled) {
        fail('FORBIDDEN', 'Only a linked parent can turn quiet hours off')
      }
      next.quiet_hours_enabled = patch.quietHoursEnabled
    }
    if (patch.quietHoursTimeZone !== undefined) {
      if (patch.quietHoursTimeZone !== null && !isValidTimeZone(patch.quietHoursTimeZone)) {
        fail('VALIDATION_FAILED', 'quietHoursTimeZone must be a valid IANA time zone')
      }
      next.quiet_hours_time_zone = patch.quietHoursTimeZone
    }
    if (patch.messagingMode !== undefined) {
      const modes: TeenMessagingMode[] = ['followed-only', 'parents-only', 'off']
      if (!modes.includes(patch.messagingMode)) fail('VALIDATION_FAILED', 'messagingMode must be followed-only, parents-only or off')
      if (!byParent && !isMessagingModeAtLeastAsStrict(patch.messagingMode, row.messaging_mode)) {
        fail('FORBIDDEN', 'Only a linked parent can loosen messaging')
      }
      next.messaging_mode = patch.messagingMode
    }
    if (patch.sensitiveContentLimited !== undefined) {
      if (!byParent && patch.sensitiveContentLimited === false && row.sensitive_content_limited) {
        fail('FORBIDDEN', 'Only a linked parent can lift sensitive-content limits')
      }
      next.sensitive_content_limited = patch.sensitiveContentLimited
    }
    if (patch.downloadsEnabled !== undefined) {
      if (!byParent && patch.downloadsEnabled === true && !row.downloads_enabled) {
        fail('FORBIDDEN', 'Only a linked parent can enable downloads')
      }
      next.downloads_enabled = patch.downloadsEnabled
    }
    return next
  }

  // ---- family links ------------------------------------------------------

  private async profileSummary(actorId: string): Promise<FamilyProfileDto> {
    const row = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle', 'display_name', 'avatar_url'])
      .where('actor_id', '=', actorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Profile not found')
    return {actorId: row.actor_id, handle: row.handle, displayName: row.display_name, avatarUrl: row.avatar_url}
  }

  private async linkDto(row: LinkRow): Promise<FamilyLinkDto> {
    const [parent, teen] = await Promise.all([this.profileSummary(row.parent_actor_id), this.profileSummary(row.teen_actor_id)])
    return {
      id: row.id,
      parent,
      teen,
      status: row.status,
      requestedBy: row.requested_by,
      parentAgeVerified: row.parent_age_verified,
      createdAt: row.created_at.toISOString(),
      decidedAt: row.decided_at?.toISOString() ?? null,
      revokedAt: row.revoked_at?.toISOString() ?? null,
    }
  }

  private async activeLink(parentActorId: string, teenActorId: string, executor: Executor = this.db): Promise<LinkRow | undefined> {
    return executor
      .selectFrom('greenfield_family_links')
      .selectAll()
      .where('parent_actor_id', '=', parentActorId)
      .where('teen_actor_id', '=', teenActorId)
      .where('status', '=', 'active')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  }

  private async requireActiveLink(parentActorId: string, teenActorId: string): Promise<LinkRow> {
    const link = await this.activeLink(parentActorId, teenActorId)
    if (!link) fail('FORBIDDEN', 'No active Family Centre link to this teen')
    return link
  }

  /**
   * A parent links to a teen by handle. The teen must accept before the
   * link is active. The parent must not be a known minor (a date of birth
   * proving under-18 blocks the link); a parent with no date of birth on
   * file may still link, but the link is marked parentAgeVerified=false
   * so the teen is told the parent's age is unverified.
   */
  async createLink(parentActorId: string, teenHandle: string, now: Date = new Date()): Promise<FamilyLinkDto> {
    if (!this.config.enabled) fail('FORBIDDEN', 'Family Centre is disabled')
    const handle = String(teenHandle ?? '').replace(/^@/, '').trim().toLowerCase()
    if (!handle) fail('VALIDATION_FAILED', 'teenHandle is required')
    const teen = await this.db
      .selectFrom('profiles as p')
      .innerJoin('actors as a', 'a.id', 'p.actor_id')
      .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
      .select(['p.actor_id', 'ga.date_of_birth'])
      .where(sql`lower(p.handle)`, '=', handle)
      .where('p.deleted_at', 'is', null)
      .where('a.deleted_at', 'is', null)
      .where('ga.status', '=', 'active')
      .executeTakeFirst()
    if (!teen) fail('NOT_FOUND', 'Teen account not found')
    if (teen.actor_id === parentActorId) fail('VALIDATION_FAILED', 'You cannot link to yourself')
    const teenAgeGroup = ageGroupForDateOfBirth(teen.date_of_birth, now, this.config)
    if (teenAgeGroup !== 'teen' && teenAgeGroup !== 'young-teen') {
      fail('VALIDATION_FAILED', 'Family Centre links are for under-18 accounts')
    }
    const parentDob = await this.dateOfBirthForActor(parentActorId)
    if (parentDob && ageOn(parentDob, now) < this.config.teenAge) {
      fail('FORBIDDEN', 'A linked parent must be 18 or older')
    }
    const liveLinks = await this.db
      .selectFrom('greenfield_family_links')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('teen_actor_id', '=', teen.actor_id)
      .where('status', 'in', ['pending', 'active'])
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if ((liveLinks?.count ?? 0) >= this.config.maxParentsPerTeen) {
      fail('CONFLICT', 'This teen already has the maximum number of linked parents')
    }
    const existing = await this.db
      .selectFrom('greenfield_family_links')
      .selectAll()
      .where('parent_actor_id', '=', parentActorId)
      .where('teen_actor_id', '=', teen.actor_id)
      .where('status', 'in', ['pending', 'active'])
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (existing) fail('CONFLICT', 'A link to this teen already exists')
    const row = await this.db
      .insertInto('greenfield_family_links')
      .values({
        id: randomUUID(),
        parent_actor_id: parentActorId,
        teen_actor_id: teen.actor_id,
        status: 'pending',
        requested_by: 'parent',
        parent_age_verified: parentDob !== null && ageOn(parentDob, now) >= this.config.teenAge,
        created_at: now,
        updated_at: now,
        decided_at: null,
        revoked_at: null,
        deleted_at: null,
        version: 1,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    await this.ensureSettings(teen.actor_id)
    return this.linkDto(row)
  }

  async listLinks(actorId: string): Promise<{asParent: FamilyLinkDto[]; asTeen: FamilyLinkDto[]}> {
    const rows = await this.db
      .selectFrom('greenfield_family_links')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where(eb => eb.or([eb('parent_actor_id', '=', actorId), eb('teen_actor_id', '=', actorId)]))
      .orderBy('created_at', 'desc')
      .execute()
    const asParent: FamilyLinkDto[] = []
    const asTeen: FamilyLinkDto[] = []
    for (const row of rows) {
      const dto = await this.linkDto(row)
      if (row.parent_actor_id === actorId) asParent.push(dto)
      else asTeen.push(dto)
    }
    return {asParent, asTeen}
  }

  private async linkForActor(actorId: string, linkId: string): Promise<LinkRow> {
    const row = await this.db
      .selectFrom('greenfield_family_links')
      .selectAll()
      .where('id', '=', linkId)
      .where('deleted_at', 'is', null)
      .where(eb => eb.or([eb('parent_actor_id', '=', actorId), eb('teen_actor_id', '=', actorId)]))
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Family link not found')
    return row
  }

  /** The teen accepts a pending link. Only the teen can accept. */
  async acceptLink(actorId: string, linkId: string, now: Date = new Date()): Promise<FamilyLinkDto> {
    const row = await this.linkForActor(actorId, linkId)
    if (row.teen_actor_id !== actorId) fail('FORBIDDEN', 'Only the teen can accept a Family Centre link')
    if (row.status !== 'pending') fail('CONFLICT', 'This link is no longer pending')
    const updated = await this.db
      .updateTable('greenfield_family_links')
      .set({status: 'active', decided_at: now, updated_at: now, version: row.version + 1})
      .where('id', '=', linkId)
      .where('version', '=', row.version)
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.linkDto(updated)
  }

  /** The teen declines a pending link. Only the teen can decline. */
  async declineLink(actorId: string, linkId: string, now: Date = new Date()): Promise<FamilyLinkDto> {
    const row = await this.linkForActor(actorId, linkId)
    if (row.teen_actor_id !== actorId) fail('FORBIDDEN', 'Only the teen can decline a Family Centre link')
    if (row.status !== 'pending') fail('CONFLICT', 'This link is no longer pending')
    const updated = await this.db
      .updateTable('greenfield_family_links')
      .set({status: 'declined', decided_at: now, updated_at: now, version: row.version + 1})
      .where('id', '=', linkId)
      .where('version', '=', row.version)
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.linkDto(updated)
  }

  /**
   * Either side revokes a pending or active link. A teen can always
   * unlink themselves — revocation never needs the other side's consent.
   */
  async revokeLink(actorId: string, linkId: string, now: Date = new Date()): Promise<FamilyLinkDto> {
    const row = await this.linkForActor(actorId, linkId)
    if (row.status !== 'pending' && row.status !== 'active') fail('CONFLICT', 'This link is already closed')
    const updated = await this.db
      .updateTable('greenfield_family_links')
      .set({status: 'revoked', revoked_at: now, updated_at: now, version: row.version + 1})
      .where('id', '=', linkId)
      .where('version', '=', row.version)
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.linkDto(updated)
  }

  // ---- children + summaries ------------------------------------------------

  async listChildren(parentActorId: string, now: Date = new Date()): Promise<FamilyChildDto[]> {
    const links = await this.db
      .selectFrom('greenfield_family_links')
      .selectAll()
      .where('parent_actor_id', '=', parentActorId)
      .where('status', '=', 'active')
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .execute()
    const children: FamilyChildDto[] = []
    for (const link of links) {
      const [teen, settings, ageGroup] = await Promise.all([
        this.profileSummary(link.teen_actor_id),
        this.getSettings(link.teen_actor_id, now),
        this.ageGroupForActor(link.teen_actor_id, now),
      ])
      children.push({teen, ageGroup, linkId: link.id, linkedSince: link.created_at.toISOString(), settings})
    }
    return children
  }

  /**
   * Parent activity summary for one linked teen. Time spent (heartbeat
   * minutes), follows and reports — and NOTHING about DMs: no
   * conversations, no messages, no message counts. Report entries carry
   * category/status only, never the report details text.
   */
  async getChildSummary(parentActorId: string, teenActorId: string, now: Date = new Date()): Promise<FamilyChildSummaryDto> {
    await this.requireActiveLink(parentActorId, teenActorId)
    const [teen, settings, ageGroup, profileRow] = await Promise.all([
      this.profileSummary(teenActorId),
      this.getSettings(teenActorId, now),
      this.ageGroupForActor(teenActorId, now),
      this.db.selectFrom('profiles').select('id').where('actor_id', '=', teenActorId).where('deleted_at', 'is', null).executeTakeFirst(),
    ])
    const today = utcDayString(now)
    const weekAgo = new Date(now.getTime() - 7 * 24 * 3_600_000)
    const [todayRow, weekRows, followingCount, followersCount, recentFollows] = await Promise.all([
      this.db
        .selectFrom('greenfield_teen_daily_activity')
        .select('active_minutes')
        .where('actor_id', '=', teenActorId)
        .where('day', '=', new Date(`${today}T00:00:00.000Z`))
        .executeTakeFirst(),
      this.db
        .selectFrom('greenfield_teen_daily_activity')
        .select(sql<number>`coalesce(sum(active_minutes), 0)::int`.as('total'))
        .where('actor_id', '=', teenActorId)
        .where('day', '>=', new Date(`${utcDayString(weekAgo)}T00:00:00.000Z`))
        .executeTakeFirst(),
      this.db
        .selectFrom('follows')
        .select(sql<number>`count(*)::int`.as('count'))
        .where('follower_actor_id', '=', teenActorId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
      this.db
        .selectFrom('follows')
        .select(sql<number>`count(*)::int`.as('count'))
        .where('followed_actor_id', '=', teenActorId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
      this.db
        .selectFrom('follows as f')
        .innerJoin('profiles as p', 'p.actor_id', 'f.followed_actor_id')
        .select(['p.handle', 'p.display_name', 'f.created_at'])
        .where('f.follower_actor_id', '=', teenActorId)
        .where('f.deleted_at', 'is', null)
        .where('p.deleted_at', 'is', null)
        .orderBy('f.created_at', 'desc')
        .limit(10)
        .execute(),
    ])
    const [filedByTeen, filedAgainstTeen, filedOnBehalf] = await Promise.all([
      this.reportSlice(sql`reporter_actor_id = ${teenActorId}`),
      this.reportsAgainstTeen(teenActorId, profileRow?.id ?? null),
      this.reportSlice(sql`on_behalf_of_actor_id = ${teenActorId}`),
    ])
    return {
      teen,
      ageGroup,
      screenTime: {
        todayMinutes: todayRow?.active_minutes ?? 0,
        weekMinutes: weekRows?.total ?? 0,
        dailyLimitMinutes: settings.dailyScreenTimeMinutes,
        quietHours: {
          enabled: settings.quietHoursEnabled,
          start: settings.quietHoursStart,
          end: settings.quietHoursEnd,
          timeZone: settings.quietHoursTimeZone,
          activeNow: settings.quietHoursActiveNow,
        },
      },
      follows: {
        followingCount: followingCount?.count ?? 0,
        followersCount: followersCount?.count ?? 0,
        recentFollows: recentFollows.map(row => ({
          handle: row.handle,
          displayName: row.display_name,
          followedAt: row.created_at.toISOString(),
        })),
      },
      reports: {filedByTeen, filedAgainstTeen, filedOnBehalf},
      settings,
    }
  }

  private async reportSlice(
    where: ReturnType<typeof sql>,
  ): Promise<{count: number; recent: FamilySummaryReport[]}> {
    const [countRow, recent] = await Promise.all([
      sql<{count: number}>`SELECT count(*)::int AS count FROM reports WHERE deleted_at IS NULL AND ${where}`.execute(this.db),
      sql<FamilySummaryReport & {created_at: Date}>`
        SELECT id, target_type AS "targetType", category, status, created_at
        FROM reports WHERE deleted_at IS NULL AND ${where}
        ORDER BY created_at DESC LIMIT 5
      `.execute(this.db),
    ])
    return {
      count: countRow.rows[0]?.count ?? 0,
      recent: recent.rows.map(row => ({
        id: row.id,
        targetType: row.targetType,
        category: row.category,
        status: row.status,
        createdAt: row.created_at.toISOString(),
      })),
    }
  }

  private async reportsAgainstTeen(
    teenActorId: string,
    teenProfileId: string | null,
  ): Promise<{count: number; recent: FamilySummaryReport[]}> {
    const where = sql`
      (target_type = 'profile' AND target_id = ${teenProfileId ?? ''})
      OR (target_type = 'post' AND target_id IN (SELECT id FROM posts WHERE author_actor_id = ${teenActorId} AND deleted_at IS NULL))
      OR (target_type = 'comment' AND target_id IN (SELECT comment_id FROM greenfield_comments WHERE author_actor_id = ${teenActorId} AND deleted_at IS NULL))
    `
    return this.reportSlice(where)
  }

  // ---- parent-managed limits ---------------------------------------------

  /** A linked parent sets any limit (either direction — parents may loosen). */
  async updateChildLimits(
    parentActorId: string,
    teenActorId: string,
    patch: UpdateChildLimitsInput,
    now: Date = new Date(),
  ): Promise<TeenSafetySettingsDto> {
    await this.requireActiveLink(parentActorId, teenActorId)
    const row = await this.ensureSettings(teenActorId)
    const ageGroup = await this.ageGroupForActor(teenActorId, now)
    const next = this.validatedSettingsPatch(row, patch, true, ageGroup)
    const updated = await this.db
      .updateTable('greenfield_teen_safety_settings')
      .set({...next, limits_set_by_parent: true, updated_at: now, version: row.version + 1})
      .where('actor_id', '=', teenActorId)
      .returningAll()
      .executeTakeFirstOrThrow()
    return this.settingsDto(teenActorId, updated, ageGroup, now)
  }

  /**
   * Parent permission for a 16-17-year-old to hold a public profile.
   * Under-16s can never be public, even with a parent's permission
   * (TikTok/IG norm). Revoking the permission flips a public teen
   * profile back to followers-only.
   */
  async setAllowPublicProfile(
    parentActorId: string,
    teenActorId: string,
    allowed: boolean,
    now: Date = new Date(),
  ): Promise<TeenSafetySettingsDto> {
    await this.requireActiveLink(parentActorId, teenActorId)
    const ageGroup = await this.ageGroupForActor(teenActorId, now)
    if (ageGroup !== 'teen') {
      fail('VALIDATION_FAILED', 'Only 16-17-year-olds can hold a public profile with a parent permission')
    }
    const row = await this.ensureSettings(teenActorId)
    const updated = await this.db.transaction().execute(async trx => {
      const next = await trx
        .updateTable('greenfield_teen_safety_settings')
        .set({
          allow_public_profile: allowed,
          allow_public_profile_granted_by_actor_id: allowed ? parentActorId : null,
          allow_public_profile_granted_at: allowed ? now : null,
          limits_set_by_parent: true,
          updated_at: now,
          version: row.version + 1,
        })
        .where('actor_id', '=', teenActorId)
        .returningAll()
        .executeTakeFirstOrThrow()
      if (!allowed) {
        await trx
          .updateTable('profiles')
          .set({visibility: 'followers', updated_at: now, version: sql<number>`version + 1`})
          .where('actor_id', '=', teenActorId)
          .where('visibility', '=', 'public')
          .where('deleted_at', 'is', null)
          .execute()
      }
      return next
    })
    return this.settingsDto(teenActorId, updated, ageGroup, now)
  }

  // ---- reporting on behalf -----------------------------------------------

  /** A linked parent may report on behalf of their teen; anyone else may not. */
  async assertCanReportOnBehalf(reporterActorId: string, onBehalfOfActorId: string): Promise<void> {
    if (reporterActorId === onBehalfOfActorId) fail('VALIDATION_FAILED', 'onBehalfOfActorId must be a different account')
    await this.requireActiveLink(reporterActorId, onBehalfOfActorId)
  }

  // ---- enforcement hooks (other domains) ---------------------------------

  /**
   * Profile visibility guard: teens cannot go public on their own.
   * 16-17 with a linked parent's permission may; under-16s never may.
   */
  async assertPublicVisibilityAllowed(actorId: string, now: Date = new Date(), executor: Executor = this.db): Promise<void> {
    if (!this.config.enabled) return
    const ageGroup = await this.ageGroupForActor(actorId, now, executor)
    if (ageGroup === 'adult' || ageGroup === 'unknown') return
    if (ageGroup === 'young-teen') {
      fail('FORBIDDEN', 'Under-16 accounts cannot have a public profile')
    }
    const row = await executor
      .selectFrom('greenfield_teen_safety_settings')
      .select('allow_public_profile')
      .where('actor_id', '=', actorId)
      .executeTakeFirst()
    if (!row?.allow_public_profile) {
      fail('FORBIDDEN', 'A linked parent must allow a public profile for this account')
    }
  }

  /**
   * DM guard: who may start a direct conversation with this recipient.
   * Adults and unknown-age accounts are unaffected. Young teens default
   * to parents-only; teens default to followed-only (accounts they
   * follow, plus linked parents). A parent-set messaging_mode of 'off'
   * blocks everyone, parents included.
   */
  async assertDirectMessageAllowed(senderActorId: string, recipientActorId: string, executor: Executor = this.db): Promise<void> {
    if (!this.config.enabled) return
    const ageGroup = await this.ageGroupForActor(recipientActorId, new Date(), executor)
    if (ageGroup === 'adult' || ageGroup === 'unknown') return
    const settings = await this.ensureSettings(recipientActorId, executor)
    if (settings.messaging_mode === 'off') {
      fail('FORBIDDEN', 'This account is not accepting direct messages')
    }
    if (await this.activeLink(senderActorId, recipientActorId, executor)) return
    if (settings.messaging_mode === 'parents-only') {
      fail('FORBIDDEN', 'This account only accepts direct messages from a linked parent')
    }
    const followed = await executor
      .selectFrom('follows')
      .select('id')
      .where('follower_actor_id', '=', recipientActorId)
      .where('followed_actor_id', '=', senderActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!followed) {
      fail('FORBIDDEN', 'This account only accepts direct messages from accounts they follow')
    }
  }

  /**
   * Quiet-hours check for push dispatch. Age-gated: only teens are ever
   * suppressed; adults and unknown-age accounts are never suppressed,
   * with or without a stored settings row. The native client enforces
   * local quiet hours; this is the server backstop.
   */
  async isTeenInQuietHours(actorId: string, now: Date = new Date()): Promise<boolean> {
    if (!this.config.enabled) return false
    return isTeenInQuietHours(this.db, actorId, now)
  }

  // (recordTeenHeartbeat lives at module level below — the messaging
  // presence path calls it without a service instance.)
}

/**
 * Module-level heartbeat recorder for the messaging presence path
 * (no config needed — only teens with a settings row are tracked).
 */
export async function recordTeenHeartbeat(db: ModulaDb, actorId: string, at: Date = new Date()): Promise<void> {
  const day = utcDayString(at)
  await sql`
    INSERT INTO greenfield_teen_daily_activity (actor_id, day, active_minutes, last_heartbeat_at, created_at, updated_at)
    SELECT ${actorId}, ${new Date(`${day}T00:00:00.000Z`)}, 1, ${at}, NOW(), NOW()
    WHERE EXISTS (SELECT 1 FROM greenfield_teen_safety_settings WHERE actor_id = ${actorId})
    ON CONFLICT (actor_id, day) DO UPDATE SET
      active_minutes = greenfield_teen_daily_activity.active_minutes + LEAST(5, GREATEST(0, EXTRACT(EPOCH FROM (${at} - greenfield_teen_daily_activity.last_heartbeat_at)) / 60)::int),
      last_heartbeat_at = ${at},
      updated_at = NOW()
  `.execute(db)
}

/**
 * Module-level quiet-hours check for push dispatch (no config needed).
 * Age-gated: only teens are ever quiet-hour suppressed. Adults (and
 * unknown-age accounts) are never suppressed — even when a settings row
 * exists for them (e.g. persisted by a pre-fix read). No row still means
 * no suppression.
 */
export async function isTeenInQuietHours(db: ModulaDb, actorId: string, now: Date = new Date()): Promise<boolean> {
  const dobRow = await db
    .selectFrom('actors as a')
    .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
    .select('ga.date_of_birth')
    .where('a.id', '=', actorId)
    .where('a.deleted_at', 'is', null)
    .executeTakeFirst()
  const ageGroup = ageGroupForDateOfBirth(dobRow?.date_of_birth ?? null, now, TEEN_SAFETY_DEFAULTS)
  if (ageGroup !== 'teen' && ageGroup !== 'young-teen') return false
  const row = await db
    .selectFrom('greenfield_teen_safety_settings')
    .select(['quiet_hours_enabled', 'quiet_hours_start', 'quiet_hours_end', 'quiet_hours_time_zone'])
    .where('actor_id', '=', actorId)
    .executeTakeFirst()
  if (!row) return false
  return isQuietHours(now, {
    enabled: row.quiet_hours_enabled,
    start: row.quiet_hours_start,
    end: row.quiet_hours_end,
    timeZone: row.quiet_hours_time_zone,
  })
}
