import {randomUUID} from 'node:crypto'
import type {ProfileTabDto} from '@modula/api-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {NOT_INSTALLED_STATUSES} from '../../modules/installation-status.js'
import {
  assertHttpUrl,
  cleanProfileTabIcon,
  cleanProfileTabTitle,
  resolveForkTargets,
  validateProfileTabsSection,
  PROFILE_TAB_BUILTIN_KEYS,
  type ForkTargetResolver,
  type ProfileTabBuiltinKey,
  type ProfileTabSectionEntry,
  type ProfileTabTarget,
} from './package-section.js'

export const MAX_CUSTOM_PROFILE_TABS = 20

export const BUILTIN_PROFILE_TABS: Array<{builtinKey: ProfileTabBuiltinKey; title: string; icon: string}> = [
  {builtinKey: 'posts', title: 'Posts', icon: 'square.grid.2x2'},
  {builtinKey: 'media', title: 'Media', icon: 'photo'},
  {builtinKey: 'pictures', title: 'Pictures', icon: 'photo.on.rectangle'},
  {builtinKey: 'video', title: 'Video', icon: 'play.rectangle'},
  {builtinKey: 'modules', title: 'Modules', icon: 'square.grid.3x3'},
  {builtinKey: 'saved', title: 'Saved', icon: 'bookmark'},
]

type TabRow = {
  tab_id: string
  owner_actor_id: string
  kind: string
  builtin_key: string | null
  title: string
  icon: string | null
  target: unknown
  position: number
  hidden: boolean
  version: number
  created_at: Date
  updated_at: Date
}

export type CreateProfileTabInput = {
  kind: string
  title: string
  icon?: string | null
  target?: unknown
}

export type PatchProfileTabInput = {
  title?: string
  icon?: string | null
  target?: unknown
  hidden?: boolean
  expectedVersion: number
}

function domainError(message: string, code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT') {
  return Object.assign(new Error(message), {code})
}

function tabDto(row: TabRow): ProfileTabDto {
  return {
    id: row.tab_id,
    kind: row.kind as ProfileTabDto['kind'],
    builtinKey: (row.builtin_key ?? null) as ProfileTabDto['builtinKey'],
    title: row.title,
    icon: row.icon,
    target: (row.target && typeof row.target === 'object' && !Array.isArray(row.target)
      ? row.target
      : {}) as Record<string, unknown>,
    position: row.position,
    hidden: row.hidden,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

export class ProfileTabsService {
  constructor(private readonly db: ModulaDb) {}

  /** Owner's full set, hidden included, in strip order. Materialises the built-ins on first read. */
  async listForOwner(actorId: string): Promise<ProfileTabDto[]> {
    await this.ensureBuiltins(actorId)
    const rows = await this.rowsForOwner(actorId)
    return rows.map(tabDto)
  }

  /**
   * Visitor-visible set for a profile: ordered, hidden excluded unless the
   * viewer is the owner. Accepts the profile row (uses its `actor_id`) or a
   * bare owner actor id.
   */
  async listForProfile(
    profile: {actor_id: string} | string,
    viewerActorId: string | null = null,
  ): Promise<ProfileTabDto[]> {
    const ownerActorId = typeof profile === 'string' ? profile : profile.actor_id
    const all = await this.listForOwner(ownerActorId)
    if (viewerActorId === ownerActorId) return all
    return all.filter(tab => !tab.hidden)
  }

  /**
   * Batched listForProfile for a page of authors: one rows query, with
   * the existing per-owner path kept only for owners missing built-ins,
   * so ensureBuiltins materialisation (canonical positions on a fresh
   * profile, append-after-max for a partial set) is byte-for-byte the
   * single-profile behaviour. A common page, where every author already
   * has their built-ins, costs one query however many authors it holds.
   */
  async listForProfiles(
    ownerActorIds: string[],
    viewerActorId: string | null = null,
  ): Promise<Map<string, ProfileTabDto[]>> {
    const ids = [...new Set(ownerActorIds.filter(Boolean))]
    const result = new Map<string, ProfileTabDto[]>()
    if (ids.length === 0) return result
    const rows = await this.db.selectFrom('greenfield_profile_tabs').selectAll()
      .where('owner_actor_id', 'in', ids).where('deleted_at', 'is', null)
      .orderBy('position', 'asc').orderBy('tab_id', 'asc').execute() as TabRow[]
    const byOwner = new Map<string, TabRow[]>()
    for (const row of rows) byOwner.set(row.owner_actor_id, [...(byOwner.get(row.owner_actor_id) ?? []), row])
    for (const actorId of ids) {
      const owned = byOwner.get(actorId) ?? []
      const present = new Set(owned.filter(row => row.kind === 'builtin').map(row => row.builtin_key))
      if (BUILTIN_PROFILE_TABS.some(tab => !present.has(tab.builtinKey))) {
        result.set(actorId, await this.listForProfile(actorId, viewerActorId))
        continue
      }
      const all = owned.map(tabDto)
      result.set(actorId, viewerActorId === actorId ? all : all.filter(tab => !tab.hidden))
    }
    return result
  }

  async create(
    actorId: string,
    accountId: string | null,
    input: CreateProfileTabInput,
  ): Promise<ProfileTabDto> {
    if (input.kind === 'builtin') {
      throw domainError('Built-in profile tabs cannot be created', 'VALIDATION_FAILED')
    }
    if (!['collection', 'module', 'feed', 'link'].includes(input.kind)) {
      throw domainError('Profile tab kind must be one of collection, module, feed, link', 'VALIDATION_FAILED')
    }
    const title = cleanProfileTabTitle(input.title)
    const icon = cleanProfileTabIcon(input.icon)
    const resolvedAccountId = accountId ?? (await this.accountIdForActor(actorId))
    const target = await this.validateTarget(actorId, resolvedAccountId, input.kind, input.target)
    await this.ensureBuiltins(actorId)
    return this.db.transaction().execute(async trx => {
      const count = await trx.selectFrom('greenfield_profile_tabs')
        .select(sql<number>`count(*)::int`.as('count'))
        .where('owner_actor_id', '=', actorId).where('kind', '!=', 'builtin')
        .where('deleted_at', 'is', null).executeTakeFirstOrThrow()
      if (Number(count.count) >= MAX_CUSTOM_PROFILE_TABS) {
        throw domainError(`Profile tab limit reached (${MAX_CUSTOM_PROFILE_TABS} custom tabs)`, 'VALIDATION_FAILED')
      }
      const max = await trx.selectFrom('greenfield_profile_tabs')
        .select(sql<number>`coalesce(max(position), -1)::int`.as('position'))
        .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
      const now = new Date()
      const row = await trx.insertInto('greenfield_profile_tabs').values({
        tab_id: randomUUID(), owner_actor_id: actorId, kind: input.kind, builtin_key: null,
        title, icon, target: target as any, position: Number(max.position) + 1, hidden: false,
        version: 1, created_at: now, updated_at: now, deleted_at: null,
      }).returningAll().executeTakeFirstOrThrow()
      return tabDto(row as TabRow)
    })
  }

  async patch(
    actorId: string,
    accountId: string | null,
    tabId: string,
    input: PatchProfileTabInput,
  ): Promise<ProfileTabDto> {
    await this.ensureBuiltins(actorId)
    const existing = await this.ownedTab(actorId, tabId)
    const patch: Record<string, unknown> = {}
    if (input.title !== undefined) patch.title = cleanProfileTabTitle(input.title)
    if (input.icon !== undefined) patch.icon = cleanProfileTabIcon(input.icon)
    if (input.hidden !== undefined) {
      if (typeof input.hidden !== 'boolean') throw domainError('hidden must be boolean', 'VALIDATION_FAILED')
      patch.hidden = input.hidden
    }
    if (input.target !== undefined) {
      if (existing.kind === 'builtin') {
        throw domainError('Built-in profile tabs have no target', 'VALIDATION_FAILED')
      }
      const resolvedAccountId = accountId ?? (await this.accountIdForActor(actorId))
      patch.target = await this.validateTarget(actorId, resolvedAccountId, existing.kind, input.target)
    }
    if (Object.keys(patch).length === 0) {
      throw domainError('Nothing to update', 'VALIDATION_FAILED')
    }
    const now = new Date()
    const updated = await this.db.updateTable('greenfield_profile_tabs')
      .set({...patch, updated_at: now, version: input.expectedVersion + 1} as any)
      .where('tab_id', '=', tabId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).where('version', '=', input.expectedVersion)
      .executeTakeFirst()
    if (updated.numUpdatedRows !== 1n) {
      const stillThere = await this.db.selectFrom('greenfield_profile_tabs').select('tab_id')
        .where('tab_id', '=', tabId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).executeTakeFirst()
      throw domainError(stillThere ? 'Profile tab version conflict' : 'Profile tab not found', stillThere ? 'CONFLICT' : 'NOT_FOUND')
    }
    return tabDto((await this.ownedTab(actorId, tabId)) as TabRow)
  }

  /** Full order rewrite: every id must be one of the owner's tabs and the set must be complete. Atomic. */
  async reorder(actorId: string, tabIds: string[]): Promise<ProfileTabDto[]> {
    await this.ensureBuiltins(actorId)
    if (!Array.isArray(tabIds) || tabIds.length === 0 || new Set(tabIds).size !== tabIds.length) {
      throw domainError('tabIds must be a non-empty array of unique tab ids', 'VALIDATION_FAILED')
    }
    await this.db.transaction().execute(async trx => {
      const rows = await trx.selectFrom('greenfield_profile_tabs').select('tab_id')
        .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).execute()
      const owned = new Set(rows.map(row => row.tab_id))
      if (tabIds.length !== owned.size || tabIds.some(id => !owned.has(id))) {
        throw domainError('tabIds must list every one of the owner\'s profile tabs exactly once', 'VALIDATION_FAILED')
      }
      const now = new Date()
      for (const [index, tabId] of tabIds.entries()) {
        await trx.updateTable('greenfield_profile_tabs')
          .set(eb => ({position: index, updated_at: now, version: eb('version', '+', 1)}))
          .where('tab_id', '=', tabId).where('owner_actor_id', '=', actorId).execute()
      }
    })
    return this.listForOwner(actorId)
  }

  async remove(actorId: string, tabId: string): Promise<void> {
    await this.ensureBuiltins(actorId)
    const existing = await this.ownedTab(actorId, tabId)
    if (existing.kind === 'builtin') {
      throw domainError('Built-in profile tabs cannot be deleted; hide the tab instead', 'VALIDATION_FAILED')
    }
    const now = new Date()
    await this.db.updateTable('greenfield_profile_tabs')
      .set(eb => ({deleted_at: now, updated_at: now, version: eb('version', '+', 1)}))
      .where('tab_id', '=', tabId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).execute()
  }

  /**
   * Apply a package `assembly.profileTabs` section to this owner's live
   * store (§10.3): targets are re-pointed at the owner's own collections /
   * feeds / installed modules via resolveForkTargets; unresolvable targets
   * land hidden + unresolved and never keep the source owner's ids.
   * Built-in entries update the built-ins' hidden flags.
   */
  async importTabs(
    actorId: string,
    accountId: string | null,
    rawSection: unknown,
  ): Promise<ProfileTabDto[]> {
    const entries = validateProfileTabsSection(rawSection)
    const resolvedAccountId = accountId ?? (await this.accountIdForActor(actorId))
    const resolved = await resolveForkTargets(entries, this.forkResolver(actorId, resolvedAccountId))
    await this.ensureBuiltins(actorId)
    const customs = resolved.filter(entry => entry.kind !== 'builtin')
    const currentCustoms = await this.db.selectFrom('greenfield_profile_tabs')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('owner_actor_id', '=', actorId).where('kind', '!=', 'builtin')
      .where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    if (Number(currentCustoms.count) + customs.length > MAX_CUSTOM_PROFILE_TABS) {
      throw domainError(`Profile tab limit reached (${MAX_CUSTOM_PROFILE_TABS} custom tabs)`, 'VALIDATION_FAILED')
    }
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      for (const entry of resolved) {
        if (entry.kind === 'builtin' && entry.builtinKey) {
          await trx.updateTable('greenfield_profile_tabs')
            .set({hidden: entry.hidden, updated_at: now})
            .where('owner_actor_id', '=', actorId).where('builtin_key', '=', entry.builtinKey)
            .where('deleted_at', 'is', null).execute()
          continue
        }
        const max = await trx.selectFrom('greenfield_profile_tabs')
          .select(sql<number>`coalesce(max(position), -1)::int`.as('position'))
          .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
        await trx.insertInto('greenfield_profile_tabs').values({
          tab_id: randomUUID(), owner_actor_id: actorId, kind: entry.kind, builtin_key: null,
          title: entry.title, icon: entry.icon, target: entry.target as any,
          position: Number(max.position) + 1, hidden: entry.hidden, version: 1,
          created_at: now, updated_at: now, deleted_at: null,
        }).execute()
      }
    })
    return this.listForOwner(actorId)
  }

  /**
   * REPLACE-semantics apply of a package `assembly.profileTabs` section:
   * the incoming customs replace the owner's existing customs, builtins in
   * the section get their hidden flag + position from the section (title /
   * icon are never overwritten), and builtins absent from the section keep
   * their hidden flag and are repositioned after the section entries in
   * their previous relative order. Targets are re-pointed at the owner's
   * own content via resolveForkTargets, exactly as in importTabs.
   */
  async applyPackageSection(
    actorId: string,
    accountId: string | null,
    rawSection: unknown,
  ): Promise<ProfileTabDto[]> {
    const entries = validateProfileTabsSection(rawSection)
    const resolvedAccountId = accountId ?? (await this.accountIdForActor(actorId))
    const resolved = await resolveForkTargets(entries, this.forkResolver(actorId, resolvedAccountId))
    await this.ensureBuiltins(actorId)
    const customs = resolved.filter(entry => entry.kind !== 'builtin')
    if (customs.length > MAX_CUSTOM_PROFILE_TABS) {
      throw domainError(`Profile tab limit reached (${MAX_CUSTOM_PROFILE_TABS} custom tabs)`, 'VALIDATION_FAILED')
    }
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      const current = await trx.selectFrom('greenfield_profile_tabs').selectAll()
        .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null)
        .orderBy('position', 'asc').orderBy('tab_id', 'asc').execute()
      // Replace: soft-delete every current custom tab.
      await trx.updateTable('greenfield_profile_tabs')
        .set(eb => ({deleted_at: now, updated_at: now, version: eb('version', '+', 1)}))
        .where('owner_actor_id', '=', actorId).where('kind', '!=', 'builtin')
        .where('deleted_at', 'is', null).execute()
      const inSectionBuiltins = new Set<string>()
      for (const [index, entry] of resolved.entries()) {
        if (entry.kind === 'builtin' && entry.builtinKey) {
          inSectionBuiltins.add(entry.builtinKey)
          await trx.updateTable('greenfield_profile_tabs')
            .set({hidden: entry.hidden, position: index, updated_at: now})
            .where('owner_actor_id', '=', actorId).where('builtin_key', '=', entry.builtinKey)
            .where('deleted_at', 'is', null).execute()
          continue
        }
        await trx.insertInto('greenfield_profile_tabs').values({
          tab_id: randomUUID(), owner_actor_id: actorId, kind: entry.kind, builtin_key: null,
          title: entry.title, icon: entry.icon, target: entry.target as any,
          position: index, hidden: entry.hidden, version: 1,
          created_at: now, updated_at: now, deleted_at: null,
        }).execute()
      }
      // Builtins absent from the section: keep hidden, reposition after.
      let nextPosition = resolved.length
      for (const row of current) {
        if (row.kind !== 'builtin' || !row.builtin_key) continue
        if (inSectionBuiltins.has(row.builtin_key)) continue
        await trx.updateTable('greenfield_profile_tabs')
          .set({position: nextPosition, updated_at: now})
          .where('tab_id', '=', row.tab_id).where('owner_actor_id', '=', actorId)
          .where('deleted_at', 'is', null).execute()
        nextPosition += 1
      }
    })
    return this.listForOwner(actorId)
  }

  /** DB-backed fork resolver for this owner (collections by name, feeds by title, modules by id). */
  forkResolver(actorId: string, accountId: string | null): ForkTargetResolver {
    return {
      collectionByName: async (name: string) => {
        const row = await this.db.selectFrom('greenfield_saved_collections')
          .select(['collection_id', 'name'])
          .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null)
          .where(sql`lower(name)`, '=', name.toLowerCase()).executeTakeFirst()
        return row ? {id: row.collection_id, name: row.name} : null
      },
      feedByTitle: async (title: string) => {
        if (!accountId) return null
        const row = await this.db.selectFrom('greenfield_custom_feeds')
          .select(['id', 'title'])
          .where('owner_account_id', '=', accountId)
          .where(sql`lower(title)`, '=', title.toLowerCase()).executeTakeFirst()
        return row ? {id: row.id, title: row.title} : null
      },
      moduleInstalledWithProfileTab: async (moduleId: string) => {
        if (!accountId) return false
        return this.moduleTabAvailable(accountId, moduleId)
      },
    }
  }

  // -- internals -----------------------------------------------------------

  private async ensureBuiltins(actorId: string): Promise<void> {
    const existing = await this.db.selectFrom('greenfield_profile_tabs')
      .select('builtin_key')
      .where('owner_actor_id', '=', actorId).where('kind', '=', 'builtin')
      .where('deleted_at', 'is', null).execute()
    const present = new Set(existing.map(row => row.builtin_key))
    const missing = BUILTIN_PROFILE_TABS.filter(tab => !present.has(tab.builtinKey))
    if (missing.length === 0) return
    const max = await this.db.selectFrom('greenfield_profile_tabs')
      .select(sql<number>`coalesce(max(position), -1)::int`.as('position'))
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    // On a fresh profile the built-ins take the canonical positions 0..5;
    // a built-in restored later appends after the current max.
    const base = existing.length === 0 ? -1 : Number(max.position)
    const now = new Date()
    for (const [index, tab] of missing.entries()) {
      await this.db.insertInto('greenfield_profile_tabs').values({
        tab_id: randomUUID(), owner_actor_id: actorId, kind: 'builtin', builtin_key: tab.builtinKey,
        title: tab.title, icon: tab.icon, target: {} as any,
        position: existing.length === 0
          ? PROFILE_TAB_BUILTIN_KEYS.indexOf(tab.builtinKey)
          : base + 1 + index,
        hidden: false, version: 1, created_at: now, updated_at: now, deleted_at: null,
      }).onConflict(oc => oc.doNothing()).execute()
    }
  }

  private async rowsForOwner(actorId: string): Promise<TabRow[]> {
    const rows = await this.db.selectFrom('greenfield_profile_tabs').selectAll()
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null)
      .orderBy('position', 'asc').orderBy('tab_id', 'asc').execute()
    return rows as TabRow[]
  }

  private async ownedTab(actorId: string, tabId: string): Promise<TabRow> {
    const row = await this.db.selectFrom('greenfield_profile_tabs').selectAll()
      .where('tab_id', '=', tabId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('Profile tab not found', 'NOT_FOUND')
    return row as TabRow
  }

  private async accountIdForActor(actorId: string): Promise<string | null> {
    const row = await this.db.selectFrom('actors').select('account_id')
      .where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    return row?.account_id ?? null
  }

  private async validateTarget(
    actorId: string,
    accountId: string | null,
    kind: string,
    rawTarget: unknown,
  ): Promise<ProfileTabTarget> {
    const target = (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)
      ? rawTarget
      : {}) as Record<string, unknown>
    if (kind === 'collection') {
      const collectionId = target.collectionId
      if (typeof collectionId !== 'string' || !collectionId) {
        throw domainError('Collection tab target requires collectionId', 'VALIDATION_FAILED')
      }
      const row = await this.db.selectFrom('greenfield_saved_collections')
        .select(['collection_id', 'name'])
        .where('collection_id', '=', collectionId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (!row) throw domainError('Collection not found', 'NOT_FOUND')
      return {collectionId: row.collection_id, collectionName: row.name}
    }
    if (kind === 'feed') {
      const feedId = target.feedId
      if (typeof feedId !== 'string' || !feedId) {
        throw domainError('Feed tab target requires feedId', 'VALIDATION_FAILED')
      }
      if (!accountId) throw domainError('Feed tab target cannot be validated without an account', 'VALIDATION_FAILED')
      const row = await this.db.selectFrom('greenfield_custom_feeds')
        .select(['id', 'title'])
        .where('id', '=', feedId).where('owner_account_id', '=', accountId).executeTakeFirst()
      if (!row) throw domainError('Custom feed not found', 'NOT_FOUND')
      return {feedId: row.id, feedTitle: row.title}
    }
    if (kind === 'module') {
      const moduleId = target.moduleId
      if (typeof moduleId !== 'string' || !moduleId) {
        throw domainError('Module tab target requires moduleId', 'VALIDATION_FAILED')
      }
      if (!accountId || !(await this.moduleTabAvailable(accountId, moduleId))) {
        throw domainError(
          'Module is not installed or does not declare a profileTab contribution',
          'VALIDATION_FAILED',
        )
      }
      return {moduleId}
    }
    if (kind === 'link') {
      return {url: assertHttpUrl(target.url)}
    }
    throw domainError(`Unsupported profile tab kind: ${kind}`, 'VALIDATION_FAILED')
  }

  /**
   * Installed-by-account AND registered profileTab contribution, using the
   * same joins as GreenfieldModuleContributionService: contributions ->
   * published releases -> the account's extension installations, excluding
   * not-installed statuses and quarantined/revoked contributions.
   */
  private async moduleTabAvailable(accountId: string, moduleId: string): Promise<boolean> {
    const row = await this.db.selectFrom('greenfield_module_contributions')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.release_id', 'greenfield_module_contributions.release_id')
      .innerJoin('greenfield_extension_installations', 'greenfield_extension_installations.extension_version_id', 'greenfield_module_releases.extension_version_id')
      .select('greenfield_module_contributions.contribution_id')
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_contributions.module_id', '=', moduleId)
      .where('greenfield_module_contributions.contribution_type', '=', 'profileTab')
      .where('greenfield_module_releases.release_state', '=', 'published')
      .where('greenfield_module_contributions.registration_status', 'not in', ['quarantined', 'revoked'])
      .where('greenfield_extension_installations.status', 'not in', [...NOT_INSTALLED_STATUSES])
      .executeTakeFirst()
    return Boolean(row)
  }
}

export type {ProfileTabSectionEntry}
