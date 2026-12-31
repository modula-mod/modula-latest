import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {canonicalHandle} from '../../accounts/handle.js'
import {ageGroupForDateOfBirth} from '../teen-safety/policy.js'
import {TEEN_SAFETY_DEFAULTS} from '../../config/env.js'
import {accountHasOrganisationVerification} from '../identity-transfer/badges.js'
import {communityListVisibility} from '../communities/visibility.js'
import {channelExcludedActorIds} from '../channels/visibility.js'
import {pageHoursState, validateAwayMessage, validatePageHours, type PageHours} from './hours.js'

export type {PageHours} from './hours.js'

/**
 * Company Pages (design sections 1-6; decisions 2026-12-09 00:22 + 01:05).
 *
 * A page is a 1:1 extension row (greenfield_pages) on an organisation|team
 * identity; ownership is always actors.account_id. Roles are permissions
 * held by a person's PRIMARY personal actor; affiliations are dual-consent
 * display facts that confer no permissions.
 *
 * verifiedOrganisation is derived at read time from the current owner's
 * P19 organisation verification (accountHasOrganisationVerification — the
 * exact basis the ceo badge evaluation checks) and is never stored. It
 * gates public affiliation display (section 2.3): affiliations of a page
 * whose owner is not organisation-verified exist in full but display on no
 * public surface, and page.teamCount reads 0 while the gate is unmet.
 */

export const PAGE_CATEGORIES = ['company', 'brand', 'publication', 'community', 'creator'] as const
export type PageCategory = (typeof PAGE_CATEGORIES)[number]

export type PageLink = {label: string; url: string}
export type PageBlock = {
  category: string; about?: string; links: PageLink[]; verifiedOrganisation: boolean; teamCount: number
  /** Find 453, present only when the page publishes hours: the hours in the page's own zone, open-now derived at read time, and the next change as a UTC instant the visitor renders in their own time. `awayMessage` is the owner-written line shown while closed; it is never sent by the server. */
  hours?: PageHours; openNow?: boolean; closesAt?: string | null; opensAt?: string | null; awayMessage?: string
}
export type AffiliationByline = {pageActorId: string; pageHandle: string; pageDisplayName: string; title: string}

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as {code?: string}).code === '23505')
}

export function validatePageLinks(input: unknown): PageLink[] {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw domainError('VALIDATION_FAILED', 'links must be an array')
  if (input.length > 8) throw domainError('VALIDATION_FAILED', 'A page may publish at most 8 links')
  return input.map(item => {
    if (!item || typeof item !== 'object') throw domainError('VALIDATION_FAILED', 'Each link needs a label and a url')
    const label = typeof (item as {label?: unknown}).label === 'string' ? (item as {label: string}).label.trim() : ''
    const url = typeof (item as {url?: unknown}).url === 'string' ? (item as {url: string}).url.trim() : ''
    if (!label || label.length > 80) throw domainError('VALIDATION_FAILED', 'Each link label is required (max 80 characters)')
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw domainError('VALIDATION_FAILED', 'Link urls must be valid http or https urls')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw domainError('VALIDATION_FAILED', 'Link urls must be http or https')
    }
    if (url.length > 2048) throw domainError('VALIDATION_FAILED', 'Link url is too long')
    return {label, url}
  })
}

function validateCategory(input: unknown): PageCategory {
  if (typeof input !== 'string' || !(PAGE_CATEGORIES as readonly string[]).includes(input)) {
    throw domainError('VALIDATION_FAILED', `category must be one of: ${PAGE_CATEGORIES.join(', ')}`)
  }
  return input as PageCategory
}

function validateAbout(input: unknown): string | null {
  if (input === undefined || input === null) return null
  if (typeof input !== 'string') throw domainError('VALIDATION_FAILED', 'about must be a string')
  const about = input.trim()
  if (about.length > 5000) throw domainError('VALIDATION_FAILED', 'about is too long (max 5000 characters)')
  return about ? about : null
}

function validateTitle(input: unknown): string {
  const title = typeof input === 'string' ? input.trim() : ''
  if (!title || title.length > 120) throw domainError('VALIDATION_FAILED', 'title is required (max 120 characters)')
  return title
}

// ------------------------------------------------------------ DTO helpers

type PageRow = {actor_id: string; category: string; about: string | null; links: unknown; hours: unknown; away_message: string | null}

/**
 * The §1.3 page block for each actor, derived live: verifiedOrganisation
 * from the CURRENT owner's P19 organisation verification, teamCount from
 * the rows the page roster would render (active, not page-hidden) — and 0
 * while the verification gate is unmet, so the count can never disagree
 * with what displays.
 */
export async function pageBlocksForActors(db: ModulaDb, actorIds: string[]): Promise<Map<string, PageBlock>> {
  const ids = [...new Set(actorIds.filter(Boolean))]
  const result = new Map<string, PageBlock>()
  if (ids.length === 0) return result
  const pages = await db.selectFrom('greenfield_pages').selectAll().where('actor_id', 'in', ids).execute()
  if (pages.length === 0) return result
  const actors = await db.selectFrom('actors').select(['id', 'account_id']).where('id', 'in', pages.map(p => p.actor_id)).execute()
  const ownerByActor = new Map(actors.map(a => [a.id, a.account_id]))
  const verifiedByAccount = new Map<string, boolean>()
  for (const accountId of new Set(actors.map(a => a.account_id).filter(Boolean) as string[])) {
    verifiedByAccount.set(accountId, await accountHasOrganisationVerification(db, accountId))
  }
  const counts = await db
    .selectFrom('greenfield_page_affiliations')
    .select(['page_actor_id', sql<number>`count(*)::int`.as('count')])
    .where('page_actor_id', 'in', pages.map(p => p.actor_id))
    .where('state', '=', 'active')
    .where('page_hidden', '=', false)
    .groupBy('page_actor_id')
    .execute()
  const countByPage = new Map(counts.map(row => [row.page_actor_id, row.count]))
  for (const page of pages as PageRow[]) {
    const owner = ownerByActor.get(page.actor_id) ?? null
    const verified = owner ? (verifiedByAccount.get(owner) ?? false) : false
    const links = Array.isArray(page.links) ? (page.links as PageLink[]) : []
    // Stored hours were validated on the way in; re-validating on the
    // way out means a row written by anything else can never publish
    // an open-now claim this code did not check.
    let hours: PageHours | null = null
    try { hours = page.hours ? validatePageHours(page.hours) : null } catch { hours = null }
    const state = hours ? pageHoursState(hours, new Date()) : null
    result.set(page.actor_id, {
      category: page.category,
      ...(page.about ? {about: page.about} : {}),
      links,
      verifiedOrganisation: verified,
      teamCount: verified ? (countByPage.get(page.actor_id) ?? 0) : 0,
      ...(hours && state ? {hours, openNow: state.openNow, closesAt: state.closesAt, opensAt: state.opensAt} : {}),
      ...(page.away_message ? {awayMessage: page.away_message} : {}),
    })
  }
  return result
}

export async function pageBlockForActor(db: ModulaDb, actorId: string): Promise<PageBlock | null> {
  const map = await pageBlocksForActors(db, [actorId])
  return map.get(actorId) ?? null
}

/**
 * Affiliation rows displayable on the PERSON's surfaces (profile + every
 * byline), per the full §2.3 rule: state active, not person-hidden, and
 * the page owner's derived verifiedOrganisation = true. Only displayable
 * rows are ever returned, so no consumer can render a suppressed row.
 */
export async function displayableAffiliationsForPeople(
  db: ModulaDb,
  personActorIds: string[],
): Promise<Map<string, AffiliationByline[]>> {
  const ids = [...new Set(personActorIds.filter(Boolean))]
  const result = new Map<string, AffiliationByline[]>()
  if (ids.length === 0) return result
  const rows = await db
    .selectFrom('greenfield_page_affiliations')
    .innerJoin('profiles', 'profiles.actor_id', 'greenfield_page_affiliations.page_actor_id')
    .innerJoin('actors', 'actors.id', 'greenfield_page_affiliations.page_actor_id')
    .select([
      'greenfield_page_affiliations.person_actor_id as person_actor_id',
      'greenfield_page_affiliations.page_actor_id as page_actor_id',
      'greenfield_page_affiliations.title as title',
      'profiles.handle as page_handle',
      'profiles.display_name as page_display_name',
      'actors.account_id as page_owner_account_id',
    ])
    .where('greenfield_page_affiliations.person_actor_id', 'in', ids)
    .where('greenfield_page_affiliations.state', '=', 'active')
    .where('greenfield_page_affiliations.person_hidden', '=', false)
    .where('profiles.deleted_at', 'is', null)
    .orderBy('greenfield_page_affiliations.created_at', 'asc')
    .execute()
  const verifiedByAccount = new Map<string, boolean>()
  for (const accountId of new Set(rows.map(r => r.page_owner_account_id).filter(Boolean) as string[])) {
    verifiedByAccount.set(accountId, await accountHasOrganisationVerification(db, accountId))
  }
  for (const row of rows) {
    if (!row.page_owner_account_id || !verifiedByAccount.get(row.page_owner_account_id)) continue
    const list = result.get(row.person_actor_id) ?? []
    list.push({pageActorId: row.page_actor_id, pageHandle: row.page_handle, pageDisplayName: row.page_display_name, title: row.title})
    result.set(row.person_actor_id, list)
  }
  return result
}

// ------------------------------------------------------------- acting-as

/**
 * Resolve the acting actor for a write (design section 3): the header's
 * actor when the caller owns that actor OR holds a live Admin/Editor role
 * on it as a page; the caller's own authenticated actor when the header
 * is absent. The caller's actor id comes from the session, never from a
 * synthesised id: not every actor id follows the registration-time
 * naming convention (seeded and preview actors do not), and downstream
 * writes look the author up by this exact id.
 * Fails closed — a revoked role or a foreign actor is a FORBIDDEN, never a
 * silent fallback.
 */
export async function resolveActingActor(db: ModulaDb, accountId: string, headerValue: unknown, callerActorId: string): Promise<string> {
  if (headerValue === undefined || headerValue === null || (typeof headerValue === 'string' && !headerValue.trim())) {
    return callerActorId
  }
  const actingActorId = String(headerValue).trim()
  if (actingActorId === callerActorId) return callerActorId
  // The role-holder is the caller: a role is inert when the holder's
  // account is deactivated or their primary actor is deleted (design
  // section 2.1), so both are re-checked live here, not just the role row.
  const [holderActor, holderAccount] = await Promise.all([
    db.selectFrom('actors').select('id').where('id', '=', callerActorId).where('deleted_at', 'is', null).executeTakeFirst(),
    db.selectFrom('greenfield_accounts').select('status').where('account_id', '=', accountId).executeTakeFirst(),
  ])
  if (!holderActor || holderAccount?.status !== 'active') {
    throw domainError('FORBIDDEN', 'The acting identity is not available')
  }
  const actor = await db
    .selectFrom('actors')
    .select(['id', 'account_id'])
    .where('id', '=', actingActorId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!actor) throw domainError('FORBIDDEN', 'The acting identity is not available')
  if (actor.account_id === accountId) return actingActorId
  const role = await db
    .selectFrom('greenfield_page_roles')
    .select('role')
    .where('page_actor_id', '=', actingActorId)
    .where('person_actor_id', '=', callerActorId)
    .executeTakeFirst()
  if (role) {
    const page = await db.selectFrom('greenfield_pages').select('actor_id').where('actor_id', '=', actingActorId).executeTakeFirst()
    if (page) return actingActorId
  }
  throw domainError('FORBIDDEN', 'You cannot act as this identity')
}

/**
 * The manage authority line for an acting identity: resolveActingActor
 * alone is the CONTENT line (the owner or any live Admin/Editor, right
 * for posts and comments). Identity management — a page's title,
 * description and icon, creating or editing its channel, declaring or
 * clearing its fan/parody label — is the owner or an Admin, the same
 * requireManager line updatePage uses. An identity the caller owns
 * outright (their own organisation/team/secondary identity) is the
 * owner here; an Editor is refused, never silently downgraded to the
 * person behind the page. Extracted from the channel routes so every
 * manage surface shares one line instead of re-deriving it.
 */
export async function resolveManageActingActor(db: ModulaDb, accountId: string, headerValue: unknown, callerActorId: string): Promise<string> {
  const actingActorId = await resolveActingActor(db, accountId, headerValue, callerActorId)
  if (actingActorId === callerActorId) return actingActorId
  // resolveActingActor has already proved the caller owns this actor
  // or holds a live role on it as a page; this only separates the
  // owner from Admin from Editor for the manage line.
  const actor = await db.selectFrom('actors').select('account_id')
    .where('id', '=', actingActorId).where('deleted_at', 'is', null).executeTakeFirst()
  if (!actor) throw domainError('FORBIDDEN', 'The acting identity is not available')
  if (actor.account_id === accountId) return actingActorId
  const role = await db.selectFrom('greenfield_page_roles').select('role')
    .where('page_actor_id', '=', actingActorId).where('person_actor_id', '=', callerActorId).executeTakeFirst()
  if (role?.role !== 'admin') throw domainError('FORBIDDEN', 'Only the page owner or an Admin can do this')
  return actingActorId
}

// ------------------------------------------------- transfer interplay (§4)

/** The deed's page line: has page, category, and the current team counts. */
export async function pageTransferSummary(db: ModulaDb, actorId: string) {
  const page = await db.selectFrom('greenfield_pages').selectAll().where('actor_id', '=', actorId).executeTakeFirst()
  if (!page) {
    return {present: false, category: null as string | null, admins: 0, editors: 0, roleHolders: [] as Array<{personActorId: string; handle: string | null; role: string}>, activeAffiliations: 0, pendingAffiliationInvites: 0, teamAccessEndsOnTransfer: false}
  }
  const roles = await db
    .selectFrom('greenfield_page_roles')
    .leftJoin('profiles', join => join.onRef('profiles.actor_id', '=', 'greenfield_page_roles.person_actor_id').on('profiles.deleted_at', 'is', null))
    .select(['greenfield_page_roles.person_actor_id as person_actor_id', 'greenfield_page_roles.role as role', 'profiles.handle as handle'])
    .where('greenfield_page_roles.page_actor_id', '=', actorId)
    .orderBy('greenfield_page_roles.created_at', 'asc')
    .execute()
  const [activeAffiliations, pendingInvites] = await Promise.all([
    db.selectFrom('greenfield_page_affiliations').select(sql<number>`count(*)::int`.as('count')).where('page_actor_id', '=', actorId).where('state', '=', 'active').executeTakeFirst(),
    db.selectFrom('greenfield_page_affiliations').select(sql<number>`count(*)::int`.as('count')).where('page_actor_id', '=', actorId).where('state', '=', 'invited').executeTakeFirst(),
  ])
  return {
    present: true,
    category: page.category as string,
    admins: roles.filter(r => r.role === 'admin').length,
    editors: roles.filter(r => r.role === 'editor').length,
    roleHolders: roles.map(r => ({personActorId: r.person_actor_id, handle: r.handle ?? null, role: r.role as string})),
    activeAffiliations: activeAffiliations?.count ?? 0,
    pendingAffiliationInvites: pendingInvites?.count ?? 0,
    teamAccessEndsOnTransfer: true,
  }
}

/**
 * Section 4.2 inside the transfer accept transaction: page roles are
 * DELETED (the deed records whose access ended), pending affiliation
 * invites are cancelled, active affiliations survive untouched.
 */
export async function applyPageTransferEffects(db: ModulaDb, actorId: string) {
  const before = await pageTransferSummary(db, actorId)
  if (!before.present) return {revokedRoles: [] as typeof before.roleHolders, cancelledAffiliationInvites: 0}
  await db.deleteFrom('greenfield_page_roles').where('page_actor_id', '=', actorId).execute()
  const cancelled = await db
    .updateTable('greenfield_page_affiliations')
    .set({state: 'revoked', updated_at: new Date()})
    .where('page_actor_id', '=', actorId)
    .where('state', '=', 'invited')
    .executeTakeFirst()
  return {revokedRoles: before.roleHolders, cancelledAffiliationInvites: Number(cancelled.numUpdatedRows ?? 0)}
}

// ---------------------------------------------------------------- service

type PageContext = {
  page: PageRow
  ownerAccountId: string
  callerAccess: 'owner' | 'admin' | 'editor' | null
}

export class CompanyPagesService {
  constructor(private readonly db: ModulaDb) {}

  private primaryActorId(accountId: string): string {
    return `actor-${accountId}`
  }

  private async loadPageContext(pageActorId: string, callerAccountId: string): Promise<PageContext> {
    const page = await this.db.selectFrom('greenfield_pages').selectAll().where('actor_id', '=', pageActorId).executeTakeFirst()
    if (!page) throw domainError('NOT_FOUND', 'Page not found')
    const actor = await this.db.selectFrom('actors').select(['account_id']).where('id', '=', pageActorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor?.account_id) throw domainError('NOT_FOUND', 'Page not found')
    let callerAccess: PageContext['callerAccess'] = null
    if (actor.account_id === callerAccountId) callerAccess = 'owner'
    else {
      const role = await this.db
        .selectFrom('greenfield_page_roles')
        .select('role')
        .where('page_actor_id', '=', pageActorId)
        .where('person_actor_id', '=', this.primaryActorId(callerAccountId))
        .executeTakeFirst()
      if (role) callerAccess = role.role as 'admin' | 'editor'
    }
    return {page: page as PageRow, ownerAccountId: actor.account_id, callerAccess}
  }

  private requireManager(ctx: PageContext): 'owner' | 'admin' {
    if (ctx.callerAccess !== 'owner' && ctx.callerAccess !== 'admin') {
      throw domainError('FORBIDDEN', 'Only the page owner or an Admin can do this')
    }
    return ctx.callerAccess
  }

  /** Resolve a handle to a person's PRIMARY personal actor (roles and affiliations terminate at a human's primary identity). */
  private async resolvePersonByHandle(handleRaw: unknown): Promise<{personActorId: string; accountId: string; handle: string; displayName: string}> {
    if (typeof handleRaw !== 'string' || !handleRaw.trim()) throw domainError('VALIDATION_FAILED', 'A handle is required')
    const handle = canonicalHandle(handleRaw)
    const row = await this.db
      .selectFrom('profiles')
      .innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select(['profiles.actor_id as actor_id', 'profiles.handle as handle', 'profiles.display_name as display_name', 'actors.account_id as account_id'])
      .where(sql`lower(profiles.handle)`, '=', handle)
      .where('profiles.deleted_at', 'is', null)
      .where('actors.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row?.account_id) throw domainError('NOT_FOUND', 'Person not found')
    if (row.actor_id !== this.primaryActorId(row.account_id)) {
      throw domainError('VALIDATION_FAILED', 'Roles and affiliations attach to a person\u2019s primary identity, not a secondary identity')
    }
    return {personActorId: row.actor_id, accountId: row.account_id, handle: row.handle, displayName: row.display_name}
  }

  private async resolvePageByHandle(handleRaw: unknown): Promise<{pageActorId: string; handle: string; displayName: string}> {
    if (typeof handleRaw !== 'string' || !handleRaw.trim()) throw domainError('VALIDATION_FAILED', 'pageHandle is required')
    const handle = canonicalHandle(handleRaw)
    const row = await this.db
      .selectFrom('profiles')
      .innerJoin('greenfield_pages', 'greenfield_pages.actor_id', 'profiles.actor_id')
      .select(['profiles.actor_id as actor_id', 'profiles.handle as handle', 'profiles.display_name as display_name'])
      .where(sql`lower(profiles.handle)`, '=', handle)
      .where('profiles.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Page not found')
    return {pageActorId: row.actor_id, handle: row.handle, displayName: row.display_name}
  }

  /** Q6 (decided): role grants to teen accounts are refused. The marker is the P17 age-group helper over greenfield_accounts.date_of_birth — the same basis identity transfers use. */
  private async assertNotTeenAccount(accountId: string, what: string): Promise<void> {
    const account = await this.db.selectFrom('greenfield_accounts').select(['status', 'date_of_birth']).where('account_id', '=', accountId).executeTakeFirst()
    if (!account || account.status !== 'active') throw domainError('FORBIDDEN', `The ${what} account is not active`)
    const ageGroup = ageGroupForDateOfBirth(account.date_of_birth ?? null, new Date(), TEEN_SAFETY_DEFAULTS)
    if (ageGroup === 'teen' || ageGroup === 'young-teen') {
      throw domainError('FORBIDDEN', 'Teen accounts cannot hold page roles')
    }
  }

  // ------------------------------------------------------------ page CRUD

  async createPage(accountId: string, actorId: string, input: {category?: unknown; about?: unknown; links?: unknown; hours?: unknown; awayMessage?: unknown}) {
    const actor = await this.db.selectFrom('actors').selectAll().where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor || actor.account_id !== accountId) throw domainError('NOT_FOUND', 'Identity not found')
    if (actor.kind !== 'organisation' && actor.kind !== 'team') {
      throw domainError('VALIDATION_FAILED', 'Only an organisation or team identity can have a page')
    }
    const category = validateCategory(input.category)
    const about = validateAbout(input.about)
    const links = validatePageLinks(input.links)
    const hours = input.hours === undefined ? null : validatePageHours(input.hours)
    const awayMessage = validateAwayMessage(input.awayMessage)
    const existing = await this.db.selectFrom('greenfield_pages').select('actor_id').where('actor_id', '=', actorId).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'This identity already has a page')
    const now = new Date()
    try {
      await this.db
        .insertInto('greenfield_pages')
        .values({actor_id: actorId, category, about, links: jsonb(links) as never, hours: (hours ? jsonb(hours) : null) as never, away_message: awayMessage, created_at: now, updated_at: now})
        .execute()
    } catch (error) {
      if (isUniqueViolation(error)) throw domainError('CONFLICT', 'This identity already has a page')
      throw error
    }
    return {actorId, page: await pageBlockForActor(this.db, actorId)}
  }

  async updatePage(accountId: string, actorId: string, input: {category?: unknown; about?: unknown; links?: unknown; hours?: unknown; awayMessage?: unknown}) {
    const ctx = await this.loadPageContext(actorId, accountId)
    this.requireManager(ctx)
    const set: {updated_at: Date; category?: PageCategory; about?: string | null; links?: unknown; hours?: unknown; away_message?: string | null} = {updated_at: new Date()}
    if (input.category !== undefined) set.category = validateCategory(input.category)
    if (input.about !== undefined) set.about = validateAbout(input.about)
    if (input.links !== undefined) set.links = jsonb(validatePageLinks(input.links))
    // hours: null clears the published hours (and with them every
    // open-now claim); an absent field leaves them alone.
    if (input.hours !== undefined) { const hours = validatePageHours(input.hours); set.hours = hours ? jsonb(hours) : null }
    if (input.awayMessage !== undefined) set.away_message = validateAwayMessage(input.awayMessage)
    await this.db.updateTable('greenfield_pages').set(set).where('actor_id', '=', actorId).execute()
    return {actorId, page: await pageBlockForActor(this.db, actorId)}
  }

  /** Owner only (+ strong step-up at the route). Roles are deleted and affiliations revoked in the same transaction — a page's team cannot outlive the page. */
  async deletePage(accountId: string, actorId: string) {
    const ctx = await this.loadPageContext(actorId, accountId)
    if (ctx.callerAccess !== 'owner') throw domainError('FORBIDDEN', 'Only the page owner can delete the page')
    await this.db.transaction().execute(async trx => {
      await trx.deleteFrom('greenfield_page_roles').where('page_actor_id', '=', actorId).execute()
      await trx
        .updateTable('greenfield_page_affiliations')
        .set({state: 'revoked', updated_at: new Date()})
        .where('page_actor_id', '=', actorId)
        .where('state', 'in', ['invited', 'active'])
        .execute()
      await trx.deleteFrom('greenfield_pages').where('actor_id', '=', actorId).execute()
    })
    return {actorId, deleted: true}
  }

  /** GET /v1/me/pages — the switcher's source of truth: owned pages + role-held pages, with the caller's access. */
  async listMyPages(accountId: string) {
    const primaryActorId = this.primaryActorId(accountId)
    const [owned, roleHeld] = await Promise.all([
      this.db
        .selectFrom('greenfield_pages')
        .innerJoin('actors', 'actors.id', 'greenfield_pages.actor_id')
        .innerJoin('profiles', 'profiles.actor_id', 'greenfield_pages.actor_id')
        .select(['greenfield_pages.actor_id as actor_id', 'greenfield_pages.category as category', 'profiles.handle as handle', 'profiles.display_name as display_name'])
        .where('actors.account_id', '=', accountId)
        .where('actors.deleted_at', 'is', null)
        .where('profiles.deleted_at', 'is', null)
        .execute(),
      this.db
        .selectFrom('greenfield_page_roles')
        .innerJoin('greenfield_pages', 'greenfield_pages.actor_id', 'greenfield_page_roles.page_actor_id')
        .innerJoin('profiles', 'profiles.actor_id', 'greenfield_page_roles.page_actor_id')
        .select(['greenfield_page_roles.page_actor_id as actor_id', 'greenfield_page_roles.role as role', 'greenfield_pages.category as category', 'profiles.handle as handle', 'profiles.display_name as display_name'])
        .where('greenfield_page_roles.person_actor_id', '=', primaryActorId)
        .where('profiles.deleted_at', 'is', null)
        .execute(),
    ])
    const ownedIds = new Set(owned.map(row => row.actor_id))
    return {
      pages: [
        ...owned.map(row => ({actorId: row.actor_id, handle: row.handle, displayName: row.display_name, category: row.category, access: 'owner' as const, role: null as string | null})),
        ...roleHeld
          .filter(row => !ownedIds.has(row.actor_id))
          .map(row => ({actorId: row.actor_id, handle: row.handle, displayName: row.display_name, category: row.category, access: row.role as 'admin' | 'editor', role: row.role as string})),
      ],
    }
  }

  // ---------------------------------------------------------------- roles

  async grantRole(accountId: string, pageActorId: string, input: {personHandle?: unknown; role?: unknown}) {
    const role = input.role
    if (role !== 'admin' && role !== 'editor') throw domainError('VALIDATION_FAILED', 'role must be admin or editor')
    const ctx = await this.loadPageContext(pageActorId, accountId)
    if (role === 'admin' && ctx.callerAccess !== 'owner') {
      throw domainError('FORBIDDEN', 'Only the page owner can grant an Admin role')
    }
    if (role === 'editor') this.requireManager(ctx)
    const person = await this.resolvePersonByHandle(input.personHandle)
    if (person.accountId === ctx.ownerAccountId) {
      throw domainError('VALIDATION_FAILED', 'The page owner already has full access and cannot hold a role')
    }
    await this.assertNotTeenAccount(person.accountId, 'role holder\u2019s')
    const existing = await this.db
      .selectFrom('greenfield_page_roles')
      .selectAll()
      .where('page_actor_id', '=', pageActorId)
      .where('person_actor_id', '=', person.personActorId)
      .executeTakeFirst()
    if (existing && existing.role === role) throw domainError('CONFLICT', 'This person already holds this role on the page')
    if (existing && existing.role === 'admin' && ctx.callerAccess !== 'owner') {
      // Changing a role away from Admin revokes an Admin — owner only, like a revoke.
      throw domainError('FORBIDDEN', 'Only the page owner can change an Admin\u2019s role')
    }
    // Replace + insert atomically: a role change never leaves a window
    // where the person holds no role (or both).
    await this.db.transaction().execute(async trx => {
      if (existing) {
        await trx
          .deleteFrom('greenfield_page_roles')
          .where('page_actor_id', '=', pageActorId)
          .where('person_actor_id', '=', person.personActorId)
          .execute()
      }
      await trx
        .insertInto('greenfield_page_roles')
        .values({page_actor_id: pageActorId, person_actor_id: person.personActorId, role, granted_by_account_id: accountId, created_at: new Date()})
        .execute()
    })
    return {pageActorId, personActorId: person.personActorId, personHandle: person.handle, role}
  }

  async revokeRole(accountId: string, pageActorId: string, personActorId: string) {
    const ctx = await this.loadPageContext(pageActorId, accountId)
    const row = await this.db
      .selectFrom('greenfield_page_roles')
      .selectAll()
      .where('page_actor_id', '=', pageActorId)
      .where('person_actor_id', '=', personActorId)
      .executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Role not found')
    const isSelf = personActorId === this.primaryActorId(accountId)
    if (!isSelf) {
      if (row.role === 'admin' && ctx.callerAccess !== 'owner') {
        throw domainError('FORBIDDEN', 'Only the page owner can revoke an Admin role')
      }
      if (row.role === 'editor') this.requireManager(ctx)
    }
    await this.db
      .deleteFrom('greenfield_page_roles')
      .where('page_actor_id', '=', pageActorId)
      .where('person_actor_id', '=', personActorId)
      .execute()
    return {pageActorId, personActorId, revoked: true}
  }

  /** Manage view (owner/Admin): roles + affiliations incl. pending and hidden states. This is the ONLY roster read: the public profile DTO carries page.teamCount alone, never roster rows. */
  async getTeam(accountId: string, pageActorId: string) {
    const ctx = await this.loadPageContext(pageActorId, accountId)
    this.requireManager(ctx)
    const [roles, affiliations] = await Promise.all([
      this.db
        .selectFrom('greenfield_page_roles')
        .innerJoin('profiles', 'profiles.actor_id', 'greenfield_page_roles.person_actor_id')
        .select(['greenfield_page_roles.person_actor_id as person_actor_id', 'greenfield_page_roles.role as role', 'greenfield_page_roles.granted_by_account_id as granted_by_account_id', 'greenfield_page_roles.created_at as created_at', 'profiles.handle as handle', 'profiles.display_name as display_name'])
        .where('greenfield_page_roles.page_actor_id', '=', pageActorId)
        .where('profiles.deleted_at', 'is', null)
        .orderBy('greenfield_page_roles.created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('greenfield_page_affiliations')
        .innerJoin('profiles', 'profiles.actor_id', 'greenfield_page_affiliations.person_actor_id')
        .selectAll('greenfield_page_affiliations')
        .select(['profiles.handle as person_handle', 'profiles.display_name as person_display_name'])
        .where('greenfield_page_affiliations.page_actor_id', '=', pageActorId)
        .where('profiles.deleted_at', 'is', null)
        .orderBy('greenfield_page_affiliations.created_at', 'desc')
        .execute(),
    ])
    const pageProfile = await this.db.selectFrom('profiles').select(['handle', 'display_name']).where('actor_id', '=', pageActorId).where('deleted_at', 'is', null).executeTakeFirst()
    return {
      pageActorId,
      pageHandle: pageProfile?.handle ?? null,
      roles: roles.map(row => ({
        personActorId: row.person_actor_id,
        personHandle: row.handle,
        personDisplayName: row.display_name,
        role: row.role,
        grantedByAccountId: row.granted_by_account_id,
        createdAt: row.created_at.toISOString(),
      })),
      affiliations: affiliations.map(row => this.affiliationDto(row as never, {pageHandle: pageProfile?.handle ?? '', pageDisplayName: pageProfile?.display_name ?? ''})),
    }
  }

  // ---------------------------------------------------------- affiliations

  private affiliationDto(
    row: {
      affiliation_id: string; page_actor_id: string; person_actor_id: string; title: string; state: string; invited_by: string
      person_hidden: boolean; page_hidden: boolean; created_at: Date; updated_at: Date; accepted_at: Date | null
      person_handle?: string; person_display_name?: string
    },
    page: {pageHandle: string; pageDisplayName: string},
  ) {
    return {
      affiliationId: row.affiliation_id,
      pageActorId: row.page_actor_id,
      pageHandle: page.pageHandle,
      pageDisplayName: page.pageDisplayName,
      personActorId: row.person_actor_id,
      personHandle: row.person_handle ?? null,
      personDisplayName: row.person_display_name ?? null,
      title: row.title,
      state: row.state,
      invitedBy: row.invited_by,
      personHidden: row.person_hidden,
      pageHidden: row.page_hidden,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      acceptedAt: row.accepted_at?.toISOString() ?? null,
    }
  }

  private async loadAffiliation(affiliationId: string) {
    const row = await this.db.selectFrom('greenfield_page_affiliations').selectAll().where('affiliation_id', '=', affiliationId).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Affiliation not found')
    return row
  }

  private async affiliationDtoById(affiliationId: string) {
    const row = await this.loadAffiliation(affiliationId)
    const [pageProfile, personProfile] = await Promise.all([
      this.db.selectFrom('profiles').select(['handle', 'display_name']).where('actor_id', '=', row.page_actor_id).where('deleted_at', 'is', null).executeTakeFirst(),
      this.db.selectFrom('profiles').select(['handle', 'display_name']).where('actor_id', '=', row.person_actor_id).where('deleted_at', 'is', null).executeTakeFirst(),
    ])
    return this.affiliationDto(
      {...row, person_handle: personProfile?.handle, person_display_name: personProfile?.display_name} as never,
      {pageHandle: pageProfile?.handle ?? '', pageDisplayName: pageProfile?.display_name ?? ''},
    )
  }

  private async insertAffiliation(input: {pageActorId: string; personActorId: string; title: string; invitedBy: 'page' | 'person'}) {
    const now = new Date()
    const affiliationId = randomUUID()
    try {
      await this.db
        .insertInto('greenfield_page_affiliations')
        .values({
          affiliation_id: affiliationId,
          page_actor_id: input.pageActorId,
          person_actor_id: input.personActorId,
          title: input.title,
          state: 'invited',
          invited_by: input.invitedBy,
          person_hidden: false,
          page_hidden: false,
          created_at: now,
          updated_at: now,
          accepted_at: null,
        })
        .execute()
    } catch (error) {
      if (isUniqueViolation(error)) throw domainError('CONFLICT', 'An open affiliation already exists between this person and page')
      throw error
    }
    return this.affiliationDtoById(affiliationId)
  }

  /** Page-side invite (owner/Admin): the page proposes a person + title. */
  async inviteAffiliation(accountId: string, pageActorId: string, input: {personHandle?: unknown; title?: unknown}) {
    const ctx = await this.loadPageContext(pageActorId, accountId)
    this.requireManager(ctx)
    const title = validateTitle(input.title)
    const person = await this.resolvePersonByHandle(input.personHandle)
    if (person.accountId === ctx.ownerAccountId) {
      throw domainError('VALIDATION_FAILED', 'The page owner cannot be affiliated with their own page')
    }
    return this.insertAffiliation({pageActorId, personActorId: person.personActorId, title, invitedBy: 'page'})
  }

  /** Person-side request: the caller asks to be affiliated with a page under their own proposed title. */
  async requestAffiliation(accountId: string, input: {pageHandle?: unknown; title?: unknown}) {
    const title = validateTitle(input.title)
    const page = await this.resolvePageByHandle(input.pageHandle)
    const personActorId = this.primaryActorId(accountId)
    const ctx = await this.loadPageContext(page.pageActorId, accountId)
    if (ctx.ownerAccountId === accountId) {
      throw domainError('VALIDATION_FAILED', 'The page owner cannot be affiliated with their own page')
    }
    return this.insertAffiliation({pageActorId: page.pageActorId, personActorId, title, invitedBy: 'person'})
  }

  /** The inbox: invites awaiting the caller's decision, both directions. */
  async listAffiliationInvites(accountId: string) {
    const primaryActorId = this.primaryActorId(accountId)
    const asPerson = await this.db
      .selectFrom('greenfield_page_affiliations')
      .select('affiliation_id')
      .where('person_actor_id', '=', primaryActorId)
      .where('state', '=', 'invited')
      .where('invited_by', '=', 'page')
      .execute()
    const managedPageIds = (await this.listMyPages(accountId)).pages.filter(p => p.access === 'owner' || p.access === 'admin').map(p => p.actorId)
    const asPage = managedPageIds.length
      ? await this.db
          .selectFrom('greenfield_page_affiliations')
          .select('affiliation_id')
          .where('page_actor_id', 'in', managedPageIds)
          .where('state', '=', 'invited')
          .where('invited_by', '=', 'person')
          .execute()
      : []
    const ids = [...asPerson.map(r => r.affiliation_id), ...asPage.map(r => r.affiliation_id)]
    const invites = await Promise.all(ids.map(id => this.affiliationDtoById(id)))
    invites.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return {invites}
  }

  /** Only the non-initiating side decides: page invites are decided by the person; person requests by the page's managers. */
  /**
   * The caller's own affiliation rows (the person side) in EVERY state -
   * invited, active, declined, revoked - with both hide flags. The public
   * DTO only ever carries rows passing the section 2.3 display rule, so
   * the person's own surfaces (the People/Affiliations screen, the unhide
   * flow) need this private read: a hidden row must be findable to be
   * unhidden. Page-side rows are already visible to managers through
   * getTeam; this list is strictly the caller's own person-side rows.
   */
  async listMyAffiliations(accountId: string) {
    const primaryActorId = this.primaryActorId(accountId)
    const rows = await this.db
      .selectFrom('greenfield_page_affiliations')
      .select('affiliation_id')
      .where('person_actor_id', '=', primaryActorId)
      .orderBy('created_at', 'desc')
      .execute()
    const affiliations = await Promise.all(rows.map(row => this.affiliationDtoById(row.affiliation_id)))
    return {affiliations}
  }

  private async assertDecider(accountId: string, row: {page_actor_id: string; person_actor_id: string; invited_by: string}): Promise<void> {
    if (row.invited_by === 'page') {
      if (row.person_actor_id !== this.primaryActorId(accountId)) throw domainError('NOT_FOUND', 'Affiliation not found')
      return
    }
    const ctx = await this.loadPageContext(row.page_actor_id, accountId)
    if (ctx.callerAccess !== 'owner' && ctx.callerAccess !== 'admin') throw domainError('NOT_FOUND', 'Affiliation not found')
  }

  async decideAffiliation(accountId: string, affiliationId: string, decision: 'accept' | 'decline') {
    const row = await this.loadAffiliation(affiliationId)
    await this.assertDecider(accountId, row)
    if (row.state !== 'invited') throw domainError('CONFLICT', 'This affiliation invite is already closed')
    const now = new Date()
    await this.db
      .updateTable('greenfield_page_affiliations')
      .set(decision === 'accept' ? {state: 'active', accepted_at: now, updated_at: now} : {state: 'declined', updated_at: now})
      .where('affiliation_id', '=', affiliationId)
      .where('state', '=', 'invited')
      .execute()
    return this.affiliationDtoById(affiliationId)
  }

  /** Either side may revoke at any time; revocation removes the display from both sides. */
  async revokeAffiliation(accountId: string, affiliationId: string) {
    const row = await this.loadAffiliation(affiliationId)
    const isPerson = row.person_actor_id === this.primaryActorId(accountId)
    let isPageSide = false
    if (!isPerson) {
      const ctx = await this.loadPageContext(row.page_actor_id, accountId)
      isPageSide = ctx.callerAccess === 'owner' || ctx.callerAccess === 'admin'
    }
    if (!isPerson && !isPageSide) throw domainError('NOT_FOUND', 'Affiliation not found')
    if (row.state !== 'invited' && row.state !== 'active') throw domainError('CONFLICT', 'This affiliation is already closed')
    await this.db
      .updateTable('greenfield_page_affiliations')
      .set({state: 'revoked', updated_at: new Date()})
      .where('affiliation_id', '=', affiliationId)
      .where('state', 'in', ['invited', 'active'])
      .execute()
    return this.affiliationDtoById(affiliationId)
  }

  /** Hide is per-side: a person may only set person_hidden; page managers only page_hidden. */
  async patchAffiliation(accountId: string, affiliationId: string, input: {personHidden?: unknown; pageHidden?: unknown}) {
    const row = await this.loadAffiliation(affiliationId)
    if (row.state === 'declined' || row.state === 'revoked') throw domainError('CONFLICT', 'This affiliation is already closed')
    // Hide flags govern display, and an invited affiliation displays
    // nowhere yet: hiding applies once the affiliation is active. An
    // invitee who does not want the display can decline instead, and
    // either side can hide immediately after acceptance.
    if (row.state !== 'active') throw domainError('CONFLICT', 'Visibility can be changed once the affiliation is active')
    const isPerson = row.person_actor_id === this.primaryActorId(accountId)
    const set: {updated_at: Date; person_hidden?: boolean; page_hidden?: boolean} = {updated_at: new Date()}
    if (isPerson) {
      if (input.pageHidden !== undefined) throw domainError('FORBIDDEN', 'A person can only change their own side\u2019s visibility')
      if (typeof input.personHidden !== 'boolean') throw domainError('VALIDATION_FAILED', 'personHidden must be a boolean')
      set.person_hidden = input.personHidden
    } else {
      const ctx = await this.loadPageContext(row.page_actor_id, accountId)
      if (ctx.callerAccess !== 'owner' && ctx.callerAccess !== 'admin') throw domainError('NOT_FOUND', 'Affiliation not found')
      if (input.personHidden !== undefined) throw domainError('FORBIDDEN', 'Page managers can only change the page side\u2019s visibility')
      if (typeof input.pageHidden !== 'boolean') throw domainError('VALIDATION_FAILED', 'pageHidden must be a boolean')
      set.page_hidden = input.pageHidden
    }
    await this.db.updateTable('greenfield_page_affiliations').set(set).where('affiliation_id', '=', affiliationId).execute()
    return this.affiliationDtoById(affiliationId)
  }

  // -------------------------------------------------- page-owned sections

  /**
   * §5: communities and broadcast channels the page owns — real queries
   * over the shipped tables, bounded by the same visibility rules as the
   * canonical reads of those rows.
   *
   * This endpoint used to take no caller at all and return every
   * non-deleted community the page owns, private ones included, to any
   * authenticated account: name, slug, description and category of a
   * private community leaked to strangers, and so did public but
   * non-discoverable ones that are meant to be direct-link only.
   *
   * Now: the page's managers (owner or Admin — the requireManager line
   * used by the rest of this file) see everything the page owns, because
   * managing it is their legitimate access. Everyone else, an Editor
   * included, gets exactly what CommunityService.list would show them —
   * the shared communityListVisibility predicate over the viewer's own
   * membership row, so an active member still sees the private community
   * they belong to and a pending, banned or left membership grants
   * nothing. Deleted rows stay deleted for managers too.
   *
   * Broadcast channels have no visibility column and are public by
   * design; the one boundary their canonical reads apply is blocks and
   * mutes, so non-managers go through the same channelExcludedActorIds
   * set instead of being handed the title and description the channel
   * read would have withheld.
   *
   * The viewer's actor id is the session's, not a synthesised primary id:
   * community memberships and blocks are keyed on the actor the session
   * actually acts as, which is how CommunityService and
   * BroadcastChannelService receive it.
   */
  async listPageCommunities(accountId: string, viewerActorId: string, pageActorId: string) {
    const ctx = await this.loadPageContext(pageActorId, accountId)
    const manager = ctx.callerAccess === 'owner' || ctx.callerAccess === 'admin'
    let communitiesQuery = this.db
      .selectFrom('greenfield_communities as community')
      .leftJoin('greenfield_community_memberships as membership', join => join
        .onRef('membership.community_id', '=', 'community.community_id')
        .on('membership.actor_id', '=', viewerActorId))
      .select(['community.community_id', 'community.slug', 'community.name', 'community.description', 'community.category', 'community.visibility'])
      .where('community.owner_actor_id', '=', pageActorId)
      .where('community.deleted_at', 'is', null)
    if (!manager) communitiesQuery = communitiesQuery.where(communityListVisibility())
    const excluded = manager ? new Set<string>() : await channelExcludedActorIds(this.db, viewerActorId)
    const [communities, broadcastChannels] = await Promise.all([
      communitiesQuery.orderBy('community.created_at', 'asc').execute(),
      excluded.has(pageActorId)
        ? Promise.resolve([] as Array<{channel_id: string; title: string; description: string}>)
        : this.db
            .selectFrom('greenfield_broadcast_channels')
            .select(['channel_id', 'title', 'description'])
            .where('owner_actor_id', '=', pageActorId)
            .where('deleted_at', 'is', null)
            .orderBy('created_at', 'asc')
            .execute(),
    ])
    return {
      pageActorId,
      communities: communities.map(row => ({
        communityId: row.community_id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        category: row.category,
        visibility: row.visibility,
      })),
      broadcastChannels: broadcastChannels.map(row => ({channelId: row.channel_id, title: row.title, description: row.description})),
    }
  }
}
