import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {SettingsV2Service} from '../../settings-v2/service.js'
import {AppearanceService} from '../appearance/service.js'
import type {ProfileTabDto} from '@modula/api-contracts'
import {BoardLayoutService} from '../board/service.js'
import {resolveForkTargets, type ProfileTabSectionEntry} from '../profile-tabs/package-section.js'
import {ProfileTabsService} from '../profile-tabs/service.js'
import {ProfileRepository} from '../profiles/repository.js'
import {
  composeExportDocument,
  emptyAssembly,
  validateAssemblySection,
  validateIdentitySection,
  validateProfileName,
  validateProfilePackage,
  validateSettingsSection,
  validateVisibility,
  type ProfileAssembly,
  type ProfileIdentity,
  type ProfilePackageDocument,
  type ProfileSettings,
} from './package.js'

/**
 * Assembly profiles (Profile Packages design §5): named, portable
 * arrangements of the shell owned by an account. Storage + lifecycle only —
 * all document validation lives in package.ts. A profile is a named snapshot;
 * the live Board/appearance/preference stores stay per-account and are only
 * READ when the lazy default profile is composed.
 */

export const MAX_PROFILES_PER_ACCOUNT = 25

export type AssemblyProfileSummary = {
  id: string
  name: string
  visibility: 'private' | 'public'
  origin: 'created' | 'imported' | 'fork'
  source: {handle: string | null; name: string | null} | null
  version: number
  createdAt: string
  updatedAt: string
}
export type AssemblyProfileDetail = AssemblyProfileSummary & {
  identity: ProfileIdentity
  assembly: ProfileAssembly
  settings: ProfileSettings
}
export type PublicAssemblySummary = {id: string; name: string; updatedAt: string}

type AssemblyRow = Database['greenfield_profile_assemblies']

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

function fail(code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT', message: string): never {
  throw Object.assign(new Error(message), {code})
}

function summaryOf(row: AssemblyRow): AssemblyProfileSummary {
  return {
    id: row.profile_id,
    name: row.name,
    visibility: row.visibility,
    origin: row.origin,
    source: row.origin === 'fork' ? {handle: row.source_handle, name: row.source_name} : null,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function detailOf(row: AssemblyRow): AssemblyProfileDetail {
  return {
    ...summaryOf(row),
    identity: (row.identity ?? {}) as ProfileIdentity,
    assembly: (row.assembly ?? emptyAssembly()) as ProfileAssembly,
    settings: (row.settings ?? {}) as ProfileSettings,
  }
}

export type CreateProfileInput =
  | {name: unknown}
  | {name: unknown; package: unknown}
  | {name: unknown; fromProfileId: unknown}

export type PatchProfileInput = {
  name?: unknown
  visibility?: unknown
  identity?: unknown
  assembly?: unknown
  settings?: unknown
  expectedVersion?: unknown
}

export class ProfilePackageService {
  constructor(private readonly db: ModulaDb) {}

  /** Own profiles + the active binding. Lazily creates the default profile on first call. */
  async list(accountId: string): Promise<{profiles: AssemblyProfileSummary[]; activeProfileId: string | null}> {
    let rows = await this.ownRows(accountId)
    if (rows.length === 0) {
      await this.createDefaultProfile(accountId)
      rows = await this.ownRows(accountId)
    }
    return {profiles: rows.map(summaryOf), activeProfileId: await this.getActiveId(accountId)}
  }

  async get(accountId: string, profileId: string): Promise<AssemblyProfileDetail> {
    return detailOf(await this.ownRow(accountId, profileId))
  }

  async create(accountId: string, input: CreateProfileInput): Promise<AssemblyProfileDetail> {
    const name = validateProfileName(input.name)
    await this.assertUnderCap(accountId)
    let origin: AssemblyRow['origin'] = 'created'
    let identity: ProfileIdentity = {}
    let assembly: ProfileAssembly = emptyAssembly()
    let settings: ProfileSettings = {}
    if ('package' in input && input.package !== undefined) {
      const doc = validateProfilePackage(input.package)
      origin = 'imported'
      identity = doc.identity
      assembly = doc.assembly
      settings = doc.settings
    } else if ('fromProfileId' in input && input.fromProfileId !== undefined) {
      if (typeof input.fromProfileId !== 'string') fail('VALIDATION_FAILED', 'fromProfileId must be a string')
      const source = await this.ownRow(accountId, input.fromProfileId)
      identity = source.identity as ProfileIdentity
      assembly = source.assembly as ProfileAssembly
      settings = source.settings as ProfileSettings
    }
    const row = await this.insertProfile(accountId, {name, origin, identity, assembly, settings})
    return detailOf(row)
  }

  async patch(accountId: string, profileId: string, patch: PatchProfileInput): Promise<AssemblyProfileDetail> {
    const current = await this.ownRow(accountId, profileId)
    if (patch.expectedVersion !== undefined) {
      if (typeof patch.expectedVersion !== 'number' || !Number.isInteger(patch.expectedVersion) || patch.expectedVersion < 1) {
        fail('VALIDATION_FAILED', 'expectedVersion must be a positive integer')
      }
      if (patch.expectedVersion !== current.version) fail('CONFLICT', 'Version conflict')
    }
    const next = {
      name: patch.name === undefined ? current.name : validateProfileName(patch.name),
      visibility: patch.visibility === undefined ? current.visibility : validateVisibility(patch.visibility),
      identity: patch.identity === undefined ? current.identity : validateIdentitySection(patch.identity),
      assembly: patch.assembly === undefined ? current.assembly : validateAssemblySection(patch.assembly),
      settings: patch.settings === undefined ? current.settings : validateSettingsSection(patch.settings),
    }
    const updated = await this.db
      .updateTable('greenfield_profile_assemblies')
      .set({
        name: next.name,
        visibility: next.visibility,
        identity: jsonb(next.identity),
        assembly: jsonb(next.assembly),
        settings: jsonb(next.settings),
        version: current.version + 1,
        updated_at: new Date(),
      })
      .where('profile_id', '=', profileId)
      .where('owner_account_id', '=', accountId)
      .where('version', '=', current.version)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!Number(updated.numUpdatedRows)) fail('CONFLICT', 'Version conflict')
    return this.get(accountId, profileId)
  }

  /** Soft delete. Deleting the active profile clears the active binding. */
  async remove(accountId: string, profileId: string): Promise<void> {
    const row = await this.ownRow(accountId, profileId)
    await this.db
      .updateTable('greenfield_profile_assemblies')
      .set({deleted_at: new Date(), updated_at: new Date()})
      .where('profile_id', '=', row.profile_id)
      .execute()
    await this.db
      .deleteFrom('greenfield_active_assembly_profile')
      .where('account_id', '=', accountId)
      .where('profile_id', '=', profileId)
      .execute()
  }

  /** Sets the active binding; returns the full profile so the client can apply it. */
  async activate(accountId: string, profileId: string): Promise<AssemblyProfileDetail> {
    const row = await this.ownRow(accountId, profileId)
    // Apply the profile's tabs section FIRST: if the apply fails (e.g. a
    // handcrafted section over the custom-tab cap), the active binding must
    // remain exactly as it was — activation is atomic from the caller's
    // point of view, never a switched binding over unapplied tabs.
    const section = (row.assembly as ProfileAssembly | null)?.profileTabs
    if (Array.isArray(section) && section.length > 0) {
      const actorId = await this.actorIdForAccount(accountId)
      if (actorId) {
        await new ProfileTabsService(this.db).applyPackageSection(actorId, accountId, section)
      }
    }
    await this.db
      .insertInto('greenfield_active_assembly_profile')
      .values({account_id: accountId, profile_id: row.profile_id, updated_at: new Date()})
      .onConflict(oc => oc.column('account_id').doUpdateSet({profile_id: row.profile_id, updated_at: new Date()}))
      .execute()
    return detailOf(row)
  }

  async getActiveId(accountId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('greenfield_active_assembly_profile')
      .select('profile_id')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    return row?.profile_id ?? null
  }

  /** The export document for an own profile, composed field-by-field (package.ts). */
  async exportDocument(accountId: string, profileId: string): Promise<ProfilePackageDocument> {
    const row = await this.ownRow(accountId, profileId)
    let assembly: unknown = row.assembly
    const actorId = await this.actorIdForAccount(accountId)
    if (actorId) {
      const tabs = await new ProfileTabsService(this.db).listForOwner(actorId)
      const stored = (row.assembly && typeof row.assembly === 'object' && !Array.isArray(row.assembly)
        ? row.assembly
        : {}) as Record<string, unknown>
      assembly = {...stored, profileTabs: this.tabsToSection(tabs)}
    }
    return composeExportDocument({
      name: row.name,
      origin: row.origin,
      sourceHandle: row.source_handle,
      sourceName: row.source_name,
      identity: row.identity,
      assembly,
      settings: row.settings,
    })
  }

  /**
   * Public discovery for forking: the handle owner's PUBLIC assembly
   * profiles only. A missing handle, a private profile and a block in either
   * direction are all indistinguishable from an empty list.
   */
  async listPublicByHandle(handle: string, viewerActorId: string | null): Promise<PublicAssemblySummary[]> {
    const owner = await this.ownerByHandle(handle, viewerActorId)
    if (!owner) return []
    const rows = await this.db
      .selectFrom('greenfield_profile_assemblies')
      .select(['profile_id', 'name', 'updated_at'])
      .where('owner_account_id', '=', owner.accountId)
      .where('visibility', '=', 'public')
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .execute()
    return rows.map(row => ({id: row.profile_id, name: row.name, updatedAt: row.updated_at.toISOString()}))
  }

  /**
   * Forks another account's PUBLIC assembly profile. Visibility and block
   * state are re-checked server-side at fork time; the copy starts private,
   * gets a fresh id, records provenance, and its sections pass through the
   * same validator as an import (via composeExportDocument's normaliser).
   */
  async fork(
    handle: string,
    sourceProfileId: string,
    requester: {accountId: string; actorId: string},
    nameInput?: unknown,
  ): Promise<AssemblyProfileDetail> {
    const owner = await this.ownerByHandle(handle, requester.actorId)
    if (!owner || owner.accountId === requester.accountId) fail('NOT_FOUND', 'Profile not found')
    const source = await this.db
      .selectFrom('greenfield_profile_assemblies')
      .selectAll()
      .where('profile_id', '=', sourceProfileId)
      .where('owner_account_id', '=', owner.accountId)
      .where('visibility', '=', 'public')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!source) fail('NOT_FOUND', 'Profile not found')
    await this.assertUnderCap(requester.accountId)
    const name = nameInput === undefined ? source.name : validateProfileName(nameInput)
    const doc = composeExportDocument({
      name: source.name,
      origin: source.origin,
      sourceHandle: source.source_handle,
      sourceName: source.source_name,
      identity: source.identity,
      assembly: source.assembly,
      settings: source.settings,
    })
    const tabsService = new ProfileTabsService(this.db)
    const visibleTabs = await tabsService.listForProfile(owner.actorId, requester.actorId)
    // Re-point at the requester's own content before storing (§10.3: a
    // forked tab never keeps the source owner's ids, even in storage);
    // activate re-resolves the stored section, which is idempotent.
    doc.assembly.profileTabs = await resolveForkTargets(
      this.tabsToSection(visibleTabs),
      tabsService.forkResolver(requester.actorId, requester.accountId),
    )
    const row = await this.insertProfile(requester.accountId, {
      name,
      origin: 'fork',
      sourceHandle: owner.handle,
      sourceName: source.name,
      identity: doc.identity,
      assembly: doc.assembly,
      settings: doc.settings,
    })
    return detailOf(row)
  }

  // -- internals -----------------------------------------------------------

  private async ownRows(accountId: string): Promise<AssemblyRow[]> {
    return this.db
      .selectFrom('greenfield_profile_assemblies')
      .selectAll()
      .where('owner_account_id', '=', accountId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .execute()
  }

  private async ownRow(accountId: string, profileId: string): Promise<AssemblyRow> {
    const row = await this.db
      .selectFrom('greenfield_profile_assemblies')
      .selectAll()
      .where('profile_id', '=', profileId)
      .where('owner_account_id', '=', accountId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Profile not found')
    return row
  }

  private async assertUnderCap(accountId: string): Promise<void> {
    const result = await this.db
      .selectFrom('greenfield_profile_assemblies')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('owner_account_id', '=', accountId)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()
    if (result.count >= MAX_PROFILES_PER_ACCOUNT) {
      fail('VALIDATION_FAILED', `Profile limit of ${MAX_PROFILES_PER_ACCOUNT} reached`)
    }
  }

  private async insertProfile(
    accountId: string,
    input: {
      name: string
      origin: AssemblyRow['origin']
      sourceHandle?: string | null
      sourceName?: string | null
      identity: ProfileIdentity
      assembly: ProfileAssembly
      settings: ProfileSettings
    },
  ): Promise<AssemblyRow> {
    const now = new Date()
    const profileId = randomUUID()
    await this.db
      .insertInto('greenfield_profile_assemblies')
      .values({
        profile_id: profileId,
        owner_account_id: accountId,
        name: input.name,
        visibility: 'private',
        origin: input.origin,
        source_handle: input.sourceHandle ?? null,
        source_name: input.sourceName ?? null,
        identity: jsonb(input.identity),
        assembly: jsonb(input.assembly),
        settings: jsonb(input.settings),
        version: 1,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      })
      .execute()
    return this.ownRow(accountId, profileId)
  }

  /**
   * The default profile: composed from the account's live arrangement —
   * Board layout, appearance, app preferences, featured modules and identity
   * suggestions from the social profile — and bound active, so existing
   * users start with exactly one profile that IS their current arrangement.
   */
  private async createDefaultProfile(accountId: string): Promise<AssemblyRow> {
    const [board, appearance, appPreferences] = await Promise.all([
      new BoardLayoutService(this.db).get(accountId),
      new AppearanceService(this.db).get(accountId),
      new SettingsV2Service(this.db).preferences(accountId),
    ])
    const social = await this.socialProfileForAccount(accountId)
    const identity: ProfileIdentity = {}
    if (social?.display_name) identity.displayName = social.display_name.slice(0, 120)
    if (social?.bio) identity.bio = social.bio.slice(0, 500)
    if (social?.avatar_url) identity.avatarUri = social.avatar_url
    if (social?.cover_url) identity.coverUri = social.cover_url
    if (social?.cover_colour) identity.coverColour = social.cover_colour
    const assembly: ProfileAssembly = {
      tabs: [],
      boardWidgetIds: board.boardWidgetIds.slice(0, 48),
      installed: [],
      featuredModuleIds: (Array.isArray(social?.featured_module_ids) ? social.featured_module_ids : [])
        .filter(id => typeof id === 'string').slice(0, 20),
    }
    const settings: ProfileSettings = {
      appearance: {
        mode: appearance.mode,
        variant: appearance.variant,
        surface: appearance.surface,
        accentId: appearance.accentId,
        customAccent: appearance.customAccent,
        textScale: appearance.textScale,
        boldText: appearance.boldText,
        reduceMotion: appearance.reduceMotion,
        reduceTransparency: appearance.reduceTransparency,
        increaseContrast: appearance.increaseContrast,
      },
      preferences: {...appPreferences.preferences},
    }
    const name = validateProfileName(social?.display_name?.trim() ? social.display_name : 'My Profile')
    const row = await this.insertProfile(accountId, {name, origin: 'created', identity, assembly, settings})
    await this.db
      .insertInto('greenfield_active_assembly_profile')
      .values({account_id: accountId, profile_id: row.profile_id, updated_at: new Date()})
      .onConflict(oc => oc.column('account_id').doNothing())
      .execute()
    return row
  }

  private async actorIdForAccount(accountId: string): Promise<string | null> {
    const actor = await this.db
      .selectFrom('actors')
      .select('id')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    return actor?.id ?? null
  }

  /** Converts live tab DTOs to raw `assembly.profileTabs` section entries. */
  private tabsToSection(tabs: ProfileTabDto[]): ProfileTabSectionEntry[] {
    return tabs.map(tab => ({
      kind: tab.kind,
      builtinKey: tab.builtinKey ?? null,
      title: tab.title,
      icon: tab.icon,
      hidden: tab.hidden,
      target: tab.kind === 'builtin' ? {} : (tab.target as ProfileTabSectionEntry['target']),
    })) as ProfileTabSectionEntry[]
  }

  private async socialProfileForAccount(accountId: string) {
    const actor = await this.db
      .selectFrom('actors')
      .select('id')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!actor) return null
    return this.db
      .selectFrom('profiles')
      .select(['display_name', 'bio', 'avatar_url', 'cover_url', 'cover_colour', 'featured_module_ids'])
      .where('actor_id', '=', actor.id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst() ?? null
  }

  /**
   * Resolves a handle to its owner for discovery/fork, applying the profiles
   * repository's block semantics: a block in either direction hides the
   * owner entirely. Returns null when the handle is unknown or hidden.
   */
  private async ownerByHandle(
    handle: string,
    viewerActorId: string | null,
  ): Promise<{accountId: string; actorId: string; handle: string} | null> {
    const profile = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle'])
      .where(sql`lower(handle)`, '=', handle.toLowerCase())
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!profile) return null
    if (viewerActorId && viewerActorId !== profile.actor_id) {
      const blocked = await new ProfileRepository(this.db).blockedActorIds(viewerActorId)
      if (blocked.includes(profile.actor_id)) return null
    }
    const actor = await this.db
      .selectFrom('actors')
      .select('account_id')
      .where('id', '=', profile.actor_id)
      .executeTakeFirst()
    if (!actor?.account_id) return null
    return {accountId: actor.account_id, actorId: profile.actor_id, handle: profile.handle}
  }
}
